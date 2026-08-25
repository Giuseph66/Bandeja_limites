import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export async function runCommand(command, args, options = {}) {
  try {
    const result = await execFileAsync(command, args, {
      timeout: options.timeout ?? 8_000,
      maxBuffer: options.maxBuffer ?? 256 * 1024,
      ...(options.env && { env: options.env }),
    });
    return { ok: true, stdout: String(result.stdout || ""), stderr: String(result.stderr || "") };
  } catch (error) {
    return {
      ok: false,
      stdout: String(error.stdout || ""),
      stderr: String(error.stderr || error.message || ""),
    };
  }
}

export function cleanError(value) {
  return String(value).replace(/\s+/g, " ").trim().slice(0, 500);
}

export function commandInstalled(result) {
  return result.ok || !/not found|enoent/i.test(result.stderr);
}
