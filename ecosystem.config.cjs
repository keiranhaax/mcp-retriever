module.exports = {
	apps: [
		{
			name: 'mcp-retriever',
			script: '/opt/mcp-retriever/start-server.sh',
			cwd: '/opt/mcp-retriever',
			interpreter: '/bin/bash',
			// start-server.sh runs RETRIEVER_NODE_BIN when it is set (here
			// or in .env), otherwise the first node on this PATH, and logs
			// which one it chose.
			env: {
				PATH: process.env.PATH,
				HOME: process.env.HOME,
				RETRIEVER_TOOL_GROUPS: 'daily',
				...(process.env.RETRIEVER_NODE_BIN
					? { RETRIEVER_NODE_BIN: process.env.RETRIEVER_NODE_BIN }
					: {}),
			},
			autorestart: true,
			min_uptime: 10000,
			max_restarts: 10,
			restart_delay: 2000,
			kill_timeout: 10000,
			// PM2 compares this with the memory of the process it started:
			// the guard (start-server.sh execs node), not the proxy and the
			// stdio server beneath it. The guard's GUARD_MAX_TREE_RSS_MB
			// watchdog (1024 MiB by default in start-server.sh) covers the
			// whole tree.
			max_memory_restart: '512M',
			error_file: '/home/ubuntu/.pm2/logs/mcp-retriever-error.log',
			out_file: '/home/ubuntu/.pm2/logs/mcp-retriever-out.log',
			log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
		},
	],
};
