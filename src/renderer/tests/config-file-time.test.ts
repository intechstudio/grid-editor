import { it, expect } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import {
  loadConfigsFromDirectory,
  saveConfig,
} from "../../electron/src/profiles";

it("a file written from the cloud version keeps the cloud copy's time until it is edited", async () => {
  const folder = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), "grid-configs-"),
  );
  // A time that reads back 1 ms early unless it is set with care.
  const cloudCopyTime = Date.parse("2026-11-02T10:20:31.123Z");
  const listed = async () =>
    (await loadConfigsFromDirectory(folder, "configs")).find(
      (config) => config.id === "from-cloud",
    );
  const written = async () =>
    JSON.parse(
      await fs.promises.readFile(
        path.join(folder, "configs", "From the cloud.json"),
        "utf-8",
      ),
    );

  // The local file, as an older editor left it: it wrote the time field into
  // the file. The field is not read back as a time.
  fs.mkdirSync(path.join(folder, "configs"));
  fs.writeFileSync(
    path.join(folder, "configs", "Old name.json"),
    JSON.stringify({
      id: "from-cloud",
      name: "Old name",
      configType: "profile",
      setFileModifiedAt: cloudCopyTime,
    }),
  );
  const local = await listed();
  expect(local).not.toHaveProperty("setFileModifiedAt");
  expect(local.fileModifiedAt).not.toBe(cloudCopyTime);

  // Profile Cloud writes the cloud version, under its own name, and passes
  // the cloud copy's time.
  await saveConfig(folder, "configs", {
    id: "from-cloud",
    name: "From the cloud",
    configType: "profile",
    fileName: local.fileName,
    setFileModifiedAt: cloudCopyTime,
  });

  const fetched = await listed();
  expect(Math.floor(fetched.fileModifiedAt)).toBe(cloudCopyTime);
  expect(await written()).not.toHaveProperty("setFileModifiedAt");
  expect(fs.readdirSync(path.join(folder, "configs"))).toEqual([
    "From the cloud.json",
  ]);

  // An edit sends the listed config back, time included: the file gets the
  // time of the write, so backup sees it as newer than its cloud copy.
  const beforeEdit = Date.now() - 1000;
  await saveConfig(folder, "configs", { ...fetched, description: "Edited" });

  const edited = await listed();
  expect(edited.fileModifiedAt).toBeGreaterThan(beforeEdit);
  expect(await written()).not.toHaveProperty("fileModifiedAt");
});
