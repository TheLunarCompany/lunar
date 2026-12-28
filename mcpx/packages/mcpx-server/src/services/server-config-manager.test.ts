import { noOpLogger } from "@aigw/core/logging";
import fs from "fs";
import os from "os";
import path from "path";
import { InvalidSchemaError } from "../errors.js";
import { FileServerConfigManager } from "./server-config-manager.js";

describe("FileServerConfigManager.readTargetServers", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "server-config-"));

  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("throws InvalidSchemaError on a config that breaks the schema", () => {
    const configPath = path.join(dir, "servers.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify({ mcpServers: { slack: { type: "carrier-pigeon" } } }),
    );
    const manager = new FileServerConfigManager(configPath, noOpLogger);

    expect(() => manager.readTargetServers()).toThrow(InvalidSchemaError);
  });
});
