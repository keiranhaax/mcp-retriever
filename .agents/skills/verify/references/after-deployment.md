# After a deployment

Deploying is its own request and follows `docs/deployment.md`. A
build, a commit and a deployment prove nothing about each other.
Afterwards these checks are free:

1. **Both `/ready` addresses** in `docs/deployment.md` answer
   `{"status":"ready"}`. `/ping` does not reach the server.
2. **The start-up line** names the commit you deployed, without
   `-dirty`, and the right Node version:

   ```sh
   grep -aoE 'mcp-retriever [0-9.]+ \(commit [^)]+\) on Node\.js v[0-9.]+' ~/.pm2/logs/mcp-retriever-error.log | tail -1
   ```

3. **A connected client** lists the expected tools, and `result_read`
   with a made-up UUID answers "Result not found or expired". That
   call reaches the server and no provider.
4. **The process** kept its PID and restart count for a few minutes.
