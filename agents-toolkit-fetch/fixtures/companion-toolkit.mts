import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

const [command, ...args] = process.argv.slice(2);
const { values } = parseArgs({
  args,
  options: Object.fromEntries(
    ["probe", "event", "body-file", "revision", "profile", "root"].map((name) => [
      name,
      { type: "string" },
    ])
  ),
});
const git = (...command) =>
  execFileSync("git", command, { cwd: values.probe, encoding: "utf8" }).trim();

switch (command) {
  case "agents-revision": {
    const body = readFileSync(values["body-file"], "utf8");
    const match = /^Companion: tommygwu\/agents#(\d+)$/mu.exec(body);
    const ref = match ? `refs/pull/${match[1]}/head` : "refs/heads/main";
    const [revision] = git("ls-remote", "origin", ref).split("\t");
    console.log(`revision=${revision}`);
    break;
  }
  case "toolkit-paths": {
    const { revision, profile } = values;
    git("fetch", "--quiet", "--depth=1", "--filter=blob:none", "origin", revision);
    const { profiles } = JSON.parse(git("show", `${revision}:.github/toolkit-paths.json`));
    console.log(profiles[profile].join("\n"));
    break;
  }
  case "stamp": {
    const names = [".candidate-revision"];
    if (values.profile === "openclaw") names.push("packages/openclaw-shared/.candidate-revision");
    for (const name of names) {
      const file = join(values.root, name);
      writeFileSync(file, `${values.revision}\n`);
      console.log(file);
    }
    break;
  }
  default:
    throw new Error(`unexpected probe command ${command}`);
}
