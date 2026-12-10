// biome-ignore-all lint/suspicious/noConsole: CLI output lines
/**
 * REA-Kanban CLI (spec §6 layout, M8 §3): thin commands over the
 * M2–M7 seams. Usage:
 *   bun run src/cli.ts serve [--port N]
 *   bun run src/cli.ts import <projectId> <binaryPath> <platform> [binaryPath platform …]
 *   bun run src/cli.ts export <projectId>
 *   bun run src/cli.ts gate <worktreePath>
 *   bun run src/cli.ts run <cardId> [--agent opencode|claude|stub|replay]
 *   bun run src/cli.ts mcp-serve <projectId>   (board MCP server on stdio)
 */

import { join } from "node:path";
import { loadConfig } from "./config";
import { openDatabase } from "./db/client";
import { runCard } from "./dispatch/runner";
import { runQualityGate } from "./gates/runner";
import { runBoardMcpServer } from "./mcp/server";
import { importProject } from "./rea/importer";
import { start } from "./server/index";
import { exportArtifacts } from "./symbols/exporter";

function dbPathFor(dataDir: string): string {
  return join(dataDir, "board.db");
}

async function cmdServe(args: string[]): Promise<number> {
  const portIdx = args.indexOf("--port");
  if (portIdx >= 0 && args[portIdx + 1] !== undefined) {
    process.env.PORT = args[portIdx + 1] as string;
  }
  const handle = await start();
  // (#24) Serve until a termination signal — never return (and thus
  // `process.exit(0)`) immediately after startup. Short-lived
  // commands keep their exit codes.
  return new Promise<number>((resolvePromise) => {
    const shutdown = (signal: NodeJS.Signals): void => {
      handle.stop();
      resolvePromise(signal === "SIGINT" ? 130 : 143);
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });
}

async function cmdImport(args: string[]): Promise<number> {
  const [projectId, ...rest] = args;
  if (projectId === undefined || rest.length < 2 || rest.length % 2 !== 0) {
    console.error("usage: import <projectId> <binaryPath> <platform> [binaryPath platform …]");
    return 2;
  }
  const config = loadConfig();
  const db = openDatabase(dbPathFor(config.dataDir));
  try {
    const binaries: Array<{ binaryPath: string; platform: string }> = [];
    for (let i = 0; i < rest.length; i += 2) {
      binaries.push({ binaryPath: rest[i] as string, platform: rest[i + 1] as string });
    }
    const report = await importProject(db, config, projectId, binaries);
    console.log(JSON.stringify(report, null, 2));
    return 0;
  } finally {
    db.close();
  }
}

async function cmdExport(args: string[]): Promise<number> {
  const projectId = args[0];
  if (projectId === undefined) {
    console.error("usage: export <projectId>");
    return 2;
  }
  const config = loadConfig();
  const db = openDatabase(dbPathFor(config.dataDir));
  try {
    const result = exportArtifacts(db, projectId);
    console.log(JSON.stringify(result, null, 2));
    return 0;
  } finally {
    db.close();
  }
}

async function cmdGate(args: string[]): Promise<number> {
  const worktreePath = args[0];
  if (worktreePath === undefined) {
    console.error("usage: gate <worktreePath>");
    return 2;
  }
  const config = loadConfig();
  const result = await runQualityGate(worktreePath, config);
  console.log(JSON.stringify(result, null, 2));
  return result.passed ? 0 : 1;
}

async function cmdRun(args: string[]): Promise<number> {
  const cardId = args[0];
  if (cardId === undefined) {
    console.error("usage: run <cardId> [--agent opencode|claude|stub|replay]");
    return 2;
  }
  const agentIdx = args.indexOf("--agent");
  const agentRaw = agentIdx >= 0 ? args[agentIdx + 1] : undefined;
  const agent =
    agentRaw === "opencode" || agentRaw === "claude" || agentRaw === "stub" || agentRaw === "replay"
      ? agentRaw
      : undefined;
  if (agentIdx >= 0 && agent === undefined) {
    console.error(`unknown agent: ${agentRaw ?? ""} (opencode|claude|stub|replay)`);
    return 2;
  }
  const config = loadConfig();
  const db = openDatabase(dbPathFor(config.dataDir));
  try {
    const report = await runCard(db, config, cardId, agent !== undefined ? { agent } : {});
    console.log(JSON.stringify(report, null, 2));
    return report.started ? 0 : 1;
  } finally {
    db.close();
  }
}

async function cmdMcpServe(args: string[]): Promise<number> {
  const projectId = args[0];
  if (projectId === undefined) {
    console.error("usage: mcp-serve <projectId>");
    return 2;
  }
  const config = loadConfig();
  const db = openDatabase(dbPathFor(config.dataDir));
  try {
    // Blocks until stdin closes (stdio MCP transport, PR1#15).
    await runBoardMcpServer(db, projectId);
    return 0;
  } finally {
    db.close();
  }
}

const USAGE = `rea-kanban commands:
  serve [--port N]
  import <projectId> <binaryPath> <platform> [binaryPath platform …]
  export <projectId>
  gate <worktreePath>
  run <cardId> [--agent opencode|claude|stub|replay]
  mcp-serve <projectId>`;

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const [command, ...args] = argv;
  switch (command) {
    case "serve":
      return cmdServe(args);
    case "import":
      return cmdImport(args);
    case "export":
      return cmdExport(args);
    case "gate":
      return cmdGate(args);
    case "run":
      return cmdRun(args);
    case "mcp-serve":
      return cmdMcpServe(args);
    default:
      console.error(`unknown command: ${command ?? "(none)"}\n${USAGE}`);
      return 2;
  }
}

if (import.meta.main) {
  const code = await main();
  process.exit(code);
}
