/**
 * Minimal in-sandbox loopback TCP-to-Unix-socket bridge for `--unshare-net` units.
 *
 * Inside the outer bubblewrap sandbox (`--unshare-net`), each unit has its own private loopback
 * interface and no external network. The host billing proxy listens on a bind-mounted Unix domain
 * socket (`--socket`). This bridge listens on `127.0.0.1:<port>` inside the private netns, pipes
 * every TCP connection bidirectionally to the host proxy socket, and spawns the agent command with
 * inherited stdio (preserving Pi RPC framing and signals).
 *
 * Usage:
 *   node src/proxy-bridge.ts --socket <uds-path> --port <port> -- <command> [args...]
 */
import { spawn } from "node:child_process";
import { createConnection, createServer, type Socket } from "node:net";

function parseArgs(argv: string[]): { socketPath: string; port: number; cmd: string; cmdArgs: string[] } {
	const sep = argv.indexOf("--");
	if (sep < 0 || sep + 1 >= argv.length) throw new Error("proxy-bridge: expected -- <command> [args...]");
	const own = argv.slice(0, sep);
	let socketPath = "";
	let port = 18080;
	for (let i = 0; i < own.length; i++) {
		if (own[i] === "--socket" && i + 1 < own.length) socketPath = own[++i];
		else if (own[i] === "--port" && i + 1 < own.length) port = Number(own[++i]);
		else throw new Error(`proxy-bridge: unknown argument ${own[i]}`);
	}
	if (!socketPath) throw new Error("proxy-bridge: --socket is required");
	if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`proxy-bridge: invalid --port ${port}`);
	return { socketPath, port, cmd: argv[sep + 1], cmdArgs: argv.slice(sep + 2) };
}

const { socketPath, port, cmd, cmdArgs } = parseArgs(process.argv.slice(2));
const sockets = new Set<Socket>();

const server = createServer((client) => {
	const upstream = createConnection(socketPath);
	sockets.add(client);
	sockets.add(upstream);
	const teardown = () => {
		if (!client.destroyed) client.destroy();
		if (!upstream.destroyed) upstream.destroy();
	};
	client.on("error", teardown);
	upstream.on("error", teardown);
	client.on("close", (hadError) => {
		sockets.delete(client);
		if (!upstream.destroyed) {
			if (hadError) upstream.destroy();
			else upstream.end();
		}
	});
	upstream.on("close", (hadError) => {
		sockets.delete(upstream);
		if (!client.destroyed) {
			if (hadError) client.destroy();
			else client.end();
		}
	});
	client.pipe(upstream);
	upstream.pipe(client);
});

function closeAll(): void {
	for (const s of sockets) {
		if (!s.destroyed) s.destroy();
	}
	sockets.clear();
}

server.on("error", (err) => {
	process.stderr.write(`proxy-bridge: ${err.message}\n`);
	process.exit(2);
});

server.listen(port, "127.0.0.1", () => {
	const child = spawn(cmd, cmdArgs, { stdio: "inherit" });
	const forward = (sig: NodeJS.Signals) => {
		try {
			child.kill(sig);
		} catch {}
	};
	const onSigInt = () => forward("SIGINT");
	const onSigTerm = () => forward("SIGTERM");
	process.on("SIGINT", onSigInt);
	process.on("SIGTERM", onSigTerm);
	child.on("error", (err) => {
		process.off("SIGINT", onSigInt);
		process.off("SIGTERM", onSigTerm);
		process.stderr.write(`proxy-bridge: spawn failed: ${err.message}\n`);
		closeAll();
		server.close(() => process.exit(127));
	});
	child.on("exit", (code, signal) => {
		process.off("SIGINT", onSigInt);
		process.off("SIGTERM", onSigTerm);
		closeAll();
		server.close(() => {
			if (signal) process.kill(process.pid, signal);
			else process.exit(code ?? 0);
		});
	});
});
