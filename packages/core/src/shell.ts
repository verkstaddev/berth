const ANSI_PATTERN = new RegExp(
  [
    "\\u001B\\][^\\u0007]*?(?:\\u0007|\\u001B\\\\)",
    "\\u001B\\[[0-?]*[ -/]*[@-~]",
    "\\u001B[@-Z\\\\-_]",
  ].join("|"),
  "g",
);

/** Remove ANSI escape sequences and carriage returns from terminal output. */
export function stripAnsi(input: string): string {
  return input.replace(ANSI_PATTERN, "").replace(/\r/g, "");
}

/** Remove Berth's needs-input markers, keeping the rest of the message. */
export function stripNeedsMarkers(input: string): string {
  return input.replace(/\[berth:(?:needs-input|question)\]/gi, "").replace(/[ \t]+\n/g, "\n").trim();
}

export function lastNonEmptyLine(input: string): string {
  const lines = stripAnsi(input).split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = (lines[i] ?? "").trim();
    if (line.length > 0) return line;
  }
  return "";
}

export function truncate(input: string, max: number): string {
  if (max < 1) return "";
  if (input.length <= max) return input;
  if (max === 1) return "…";
  return `${input.slice(0, max - 1)}…`;
}

/**
 * Replace {prompt} with a quoted shell variable reference.
 *
 * The prompt travels in BERTH_PROMPT and is never pasted into the command
 * string. Quotes, semicolons, backticks and newlines in the prompt are data.
 * On Unix the template runs in /bin/sh. On Windows it runs in PowerShell.
 */
export function substitutePrompt(template: string, platform: NodeJS.Platform = process.platform): string {
  if (!template.includes("{prompt}")) {
    throw new Error("Agent command must contain the {prompt} placeholder");
  }
  const reference = platform === "win32" ? "$env:BERTH_PROMPT" : '"${BERTH_PROMPT}"';
  return template.split("{prompt}").join(reference);
}

export interface ShellInvocation {
  file: string;
  args: string[];
}

export function buildShellInvocation(template: string, platform: NodeJS.Platform = process.platform): ShellInvocation {
  const command = substitutePrompt(template, platform);
  if (platform === "win32") {
    return {
      file: "powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-Command", command],
    };
  }
  return { file: "/bin/sh", args: ["-c", command] };
}

/** Quote a value for safe display in a POSIX shell example. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
