// Drives a separate, clean Chrome over the DevTools protocol. It never touches
// the person's own browser profile. The connection is a private pipe, not a
// port, so other programs and web pages cannot reach it.
import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { UserError } from "./project.ts";

export function findChrome(): string {
  const { env, platform } = process;
  const candidates = [env.CHROME_PATH];
  if (platform === "darwin") {
    for (const app of ["Google Chrome", "Chromium", "Microsoft Edge", "Brave Browser"]) {
      candidates.push(`/Applications/${app}.app/Contents/MacOS/${app}`);
      candidates.push(`${env.HOME}/Applications/${app}.app/Contents/MacOS/${app}`);
    }
  } else if (platform === "win32") {
    for (const root of [env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.LOCALAPPDATA]) {
      if (!root) continue;
      candidates.push(join(root, "Google/Chrome/Application/chrome.exe"));
      candidates.push(join(root, "Microsoft/Edge/Application/msedge.exe"));
    }
  } else {
    const names = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge"];
    for (const dir of (env.PATH ?? "").split(delimiter)) {
      candidates.push(...names.map((name) => join(dir, name)));
    }
  }
  const found = candidates.find((file) => {
    if (!file || !existsSync(file)) return false;
    try {
      accessSync(file, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
  if (!found) {
    throw new UserError("Previews need Chrome, Edge or Chromium. Install one or set CHROME_PATH.");
  }
  return found;
}

type Params = Record<string, any>;
type Listener = (params: Params, sessionId?: string) => void;

export class Browser {
  private nextId = 1;
  private calls = new Map<number, { resolve: (value: Params) => void; reject: (error: Error) => void }>();
  private listeners = new Map<string, Set<Listener>>();
  private child: ChildProcess;
  private profile: string;
  closed = false;

  private constructor(child: ChildProcess, profile: string) {
    this.child = child;
    this.profile = profile;
    let rest = Buffer.alloc(0);
    (child.stdio[4] as Readable).on("data", (chunk: Buffer) => {
      rest = Buffer.concat([rest, chunk]);
      for (let end = rest.indexOf(0); end >= 0; end = rest.indexOf(0)) {
        this.receive(JSON.parse(rest.subarray(0, end).toString()));
        rest = rest.subarray(end + 1);
      }
    });
    (child.stdio[3] as Writable).on("error", () => {});
    const end = () => {
      if (this.closed) return;
      this.closed = true;
      for (const call of this.calls.values()) call.reject(new UserError("The preview browser was closed"));
      this.calls.clear();
      void rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
    };
    child.on("exit", end);
    child.on("error", end);
  }

  static async launch({ headless }: { headless: boolean }): Promise<Browser> {
    const chrome = findChrome();
    const profile = await mkdtemp(join(tmpdir(), "webmasterjs-chrome-"));
    const child = spawn(
      chrome,
      [
        `--user-data-dir=${profile}`,
        "--remote-debugging-pipe",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-sync",
        "--window-size=1280,860",
        ...(headless ? ["--headless=new"] : []),
        "about:blank",
      ],
      { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] },
    );
    const browser = new Browser(child, profile);
    await browser.send("Browser.getVersion");
    return browser;
  }

  private receive(message: Params) {
    if (message.id) {
      const call = this.calls.get(message.id);
      this.calls.delete(message.id);
      if (message.error) call?.reject(new Error(message.error.message));
      else call?.resolve(message.result);
      return;
    }
    for (const listener of this.listeners.get(message.method) ?? []) {
      listener(message.params, message.sessionId);
    }
  }

  send(method: string, params: Params = {}, sessionId?: string): Promise<Params> {
    if (this.closed) return Promise.reject(new UserError("The preview browser was closed"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.calls.set(id, { resolve, reject });
      (this.child.stdio[3] as Writable).write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
    });
  }

  on(method: string, listener: Listener): () => void {
    const set = this.listeners.get(method) ?? new Set();
    this.listeners.set(method, set.add(listener));
    return () => set.delete(listener);
  }

  once(method: string, sessionId: string, timeout: number): Promise<Params> {
    return new Promise((resolve, reject) => {
      const stop = this.on(method, (params, from) => {
        if (from !== sessionId) return;
        clearTimeout(timer);
        stop();
        resolve(params);
      });
      const timer = setTimeout(() => {
        stop();
        reject(new UserError("The page took too long to load"));
      }, timeout);
    });
  }

  async evaluate<T>(expression: string, sessionId: string): Promise<T> {
    const { result, exceptionDetails } = await this.send(
      "Runtime.evaluate",
      { expression, returnByValue: true, awaitPromise: true },
      sessionId,
    );
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  }

  async screenshot(sessionId: string): Promise<string> {
    const { data } = await this.send(
      "Page.captureScreenshot",
      { format: "jpeg", quality: 75 },
      sessionId,
    );
    return data;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    const exited = new Promise((done) => this.child.once("exit", done));
    await this.send("Browser.close").catch(() => {});
    const timer = setTimeout(() => this.child.kill("SIGKILL"), 3000);
    await exited;
    clearTimeout(timer);
  }
}
