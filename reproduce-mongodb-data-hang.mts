// Reproduces a pending data operation with MongoDB Node.js driver 6.22.0 or 7.10.0.
// Set MONGODB_COMPRESSOR=none to disable compression.
// MONGODB_URI can override the default below.
// Example: MONGODB_URI=mongodb://127.0.0.1:27127 node reproduce-mongodb-data-hang.mts

import { randomBytes } from "node:crypto";
import { MongoClient } from "mongodb";

type ClientWithTopology = MongoClient & {
  topology?: { closeCheckedOutConnections(): void };
};

const uri = process.env.MONGODB_URI ?? "mongodb://127.0.0.1:27017";
const compressor = process.env.MONGODB_COMPRESSOR ?? "zstd";
if (compressor !== "zstd" && compressor !== "none") {
  throw new Error("MONGODB_COMPRESSOR must be zstd or none");
}
const client = new MongoClient(uri, {
  // Disabling compression removes the compression window, but the large command
  // may still encounter write backpressure. This is not exclusively a compression test.
  compressors: compressor === "none" ? [] : ["zstd"],
  // Enable the public event used to schedule closure before the find is sent.
  monitorCommands: true,
  // These options are not required to reproduce the hang, but makes reproduction simpler.
  retryReads: false,
  connectTimeoutMS: 1_000,
  socketTimeoutMS: 1_000,
  serverSelectionTimeoutMS: 1_000,
  maxPoolSize: 1,
});

const startedAt = Date.now();
const log = (...args: unknown[]) =>
  console.log(`${Date.now() - startedAt} ms`, ...args);
// Random bytes compress poorly, extending compression of this otherwise valid
// query below MongoDB's 16 MiB BSON limit. This is a read filter, not an insert.
const filter = { blob: randomBytes(15 * 1024 * 1024) };
const collection = client.db("reproduction").collection("data_hang");
// Leave setup and the initial control query unaffected by the forced closure.
let closeOnFind = false;

client.on("commandStarted", (event) => {
  if (closeOnFind && event.commandName === "find") {
    log("Find command started");
    // This event precedes serialization/compression. The 5 ms timer aims to close
    // the socket while native compression is running, or during the large write.
    // This close is an easy way to trigger a hang, but is not _required_ to reproduce
    // the issue. It can also happen if the server closes the connection, or a socket
    // timeout closes the connection.
    setTimeout(() => {
      log("Closing the checked-out data connection during the write");
      // This is the same internal method MongoClient.close() uses, but leaves the client open.
      // It closes all checked-out data connections, not monitoring connections.
      // A socket closed during compression can later return false from write(),
      // leaving the driver waiting for drain/error without handling close.
      (client as ClientWithTopology).topology?.closeCheckedOutConnections();
    }, 5);
  }
});

// These are pool events. Physical socket closure and release of the checked-out
// pool slot are distinct; absence of this log does not establish socket liveness.
client.on("connectionClosed", (event) =>
  log("Connection closed", event.reason),
);
client.on("connectionCreated", (event) =>
  log("Connection created", event.connectionId),
);

async function main() {
  const stalledQueryAbort = new AbortController();
  let stalledQueryOutcome: Promise<string> | undefined;
  try {
    await client.connect();
    // Warm up a data connection before attempting the large query.
    await client.db("admin").command({ ping: 1 });

    // Verify that the server and driver can handle the same payload without a fault.
    await collection.findOne(filter);
    log("Control query completed");

    closeOnFind = true;
    const operation = collection.findOne(filter, {
      signal: stalledQueryAbort.signal,
    });
    stalledQueryOutcome = operation.then(
      () => "completed",
      (error: unknown) =>
        `rejected: ${error instanceof Error ? error.message : String(error)}`,
    );
    // Observe whether the command settles. The 3s timer only bounds observation:
    // Promise.race does not cancel the query or release its connection.
    const outcome = await Promise.race([
      stalledQueryOutcome,
      new Promise<string>((resolve) =>
        setTimeout(() => resolve("still pending after 3 seconds"), 3_000),
      ),
    ]);
    log("Second query", outcome);
    // Do not force-close the next query. The default pool has capacity to create
    // another connection, so this can succeed while the original query stays hung.
    // Success here does not prove the original operation recovered or freed its slot.
    closeOnFind = false;
    const subsequentSignal = AbortSignal.timeout(1_000);
    try {
      await collection.findOne({}, { signal: subsequentSignal });
      log("Subsequent query completed on an open client");
    } catch (error) {
      log(
        "Subsequent query rejected",
        error instanceof Error ? `${error.name}: ${error.message}` : error,
        { signalAborted: subsequentSignal.aborted },
      );
    }
    // Exit 0 means the hang was observed, rather than ordinary query success.
    if (outcome !== "still pending after 3 seconds") process.exitCode = 1;
  } finally {
    // The signal on the subsequent query cannot cancel the original checkout.
    // Release it before client.close(), which may need a pool slot for endSessions.
    stalledQueryAbort.abort(new Error("Reproduction cleanup"));
    await stalledQueryOutcome;
    await client.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
