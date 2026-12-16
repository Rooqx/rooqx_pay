declare const CLI_VERSION: string;

const reserved = ["init", "migrate", "doctor", "plans:sync", "vault:rotate", "webhook-test", "skill:sync"];

export function runCli(args: readonly string[]): number {
  const command = args[0];
  if (!command || command === "--help" || command === "-h") {
    console.log("Rooqx Pay CLI — Slice 0 scaffold\nUsage: rqxp <command>\nReserved commands: " + reserved.join(", ") + "\nOnly --help and --version are available.");
    return 0;
  }
  if (command === "--version" || command === "-v") {
    console.log(CLI_VERSION);
    return 0;
  }
  if (command === "migrate") {
    console.error("Migration 001 is reserved for Slice 1 (RFC-001). No SQL was executed.");
    return 1;
  }
  console.error(reserved.includes(command) ? `Command "${command}" is reserved for a later slice.` : `Unknown command "${command}". Run rqxp --help.`);
  return 1;
}
