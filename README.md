# MongoDB NodeJS driver commands stalling due to race condition

Due to a race condition in the NodeJS driver, a closed connection while a command is writing, can cause that command to stall indefinitely. This can affect both the internal server monitoring hello command, as well as normal queries, with different impacts.

I used Codex to assist with diagnosing the issue and suggesting a fix, but confirmed everything manually. This is a real bug we've observed in production, not just a hypothetical issue.

The trigger requires either:
1. Backpressure on the connection.
2. Delay from network-level compression delay, when zstd, zlib or snappy compression is enabled.

These conditions are rare, but we've observed this leading to production outages in two separate cases.

For monitoring hello commands, I've observed this in production on v6.22.0 of the driver. Version 7.8.0 stopped compressing hello commands, and since we're not expecting backpressure on the monitoring connection, it makes reproduction unlikely in practice with the latest driver versions. What we've observed is that the monitoring status of one node on the client changed to "unknown" due to a temporary network disruption. Then days later, when that node became primary, every command started failing with `not primary and secondaryOk=false`, even though other clients connect to the replicaset without issue.

For normal queries, the issue can be triggered due to backpressure on the connection, with or without compression enabled. Compression does make the issue more likely to trigger. We've observed a batch job stalling for multiple hours due to a MongoDB command never returning, triggered by brief network disruption. We eventually resolved the issue by restarting the process.

Our hypothesis is that both the above issues stem from a race condition in `Connection.writeCommand()`. [`Connection.writeCommand()`](https://github.com/mongodb/node-mongodb-native/blob/v7.10.0/src/cmap/connection.ts#L731) awaits compression, then writes without rechecking connection state. If the socket closed during that await, `socket.write()` returns `false`. The subsequent wait handles `drain` and `error`, but not `close`, so it stalls indefinitely. The socket is already closed, so no socket timeout helps here.

## Workarounds

Version 7.8.0+ of the driver version makes the trigger unlikely on monitoring connections, due to not compressing the `hello` command anymore, but this doesn't help for normal queries.

For normal queries, configuring a timeout using an AbortSignal for _every_ query allows recovering from the issue. This is not feasible for us in a large code base.

No `socketTimeout` or other client-side timeout helps here. The older `timeoutMS` option could potentially have been a workaround, but it is disabled in the latest 6.x or 7.x drivers.

## Reproducing & potential fix

We have produced a script that reproduces the issue. We cannot confirm with 100% certainty that this is what caused our production outage, but we can reproduce this issue consistently, and it appears likely to have been the cause of our production outage.

I'm also including a potential fix here.

Have MongoDB available on `mongosh://127.0.0.1:27017`, then run:

```sh
pnpm install
node reproduce-mongodb-data-hang.mts
```

A failure output looks like this:

```
19 ms Connection created 1
52 ms Control query completed
52 ms Find command started
69 ms Closing the checked-out data connection during the write
3052 ms Second query still pending after 3 seconds
4053 ms Subsequent query rejected MongoWaitQueueTimeoutError: Timed out while checking out a connection from connection pool { signalAborted: true }
4054 ms Connection closed error
4054 ms Connection created 2
4056 ms Connection closed poolClosed
```

To test the fix, uncomment the `patchedDependencies` in `pnpm-workspace.yaml`, rerun `pnpm install`, then rerun the script. Expected output:

```
17 ms Connection created 1
52 ms Control query completed
52 ms Find command started
66 ms Closing the checked-out data connection during the write
67 ms Connection closed error
67 ms Second query rejected: Operation interrupted because client was closed
68 ms Connection created 2
70 ms Subsequent query completed on an open client
71 ms Connection closed poolClosed
```
