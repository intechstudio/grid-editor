import fs from "fs";
import path from "path";
import { v4 as uuidv4 } from "uuid";
import util from "util";
import AdmZip from "adm-zip";
import log from "electron-log";

async function checkIfWritableDirectory(path) {
  const stats = fs.promises.stat(path).then((res) => ({
    isFile: res.isFile(),
    isDirectory: res.isDirectory(),
  }));

  return await Promise.all([stats]);
}

const readFile = util.promisify(fs.readFile);
const writeFile = util.promisify(fs.writeFile);
const readdir = util.promisify(fs.readdir);

async function migrateProfileFileToCloud(
  filePath: string,
  configType: string,
  configPath: string,
  configDirectory: string,
) {
  const id = uuidv4();
  const oldProfileBuffer = await readFile(filePath);
  const oldProfile = JSON.parse(oldProfileBuffer.toString());
  delete oldProfile.id;

  const newConfig = {
    ...oldProfile,
    localId: id,
    configType: configType,
    version: {
      major: oldProfile.version.major.toString(),
      minor: oldProfile.version.minor.toString(),
      patch: oldProfile.version.patch.toString(),
    },
  };
  await saveConfig(configPath, configDirectory, newConfig);
}

export async function migrateToProfileCloud(
  oldRootPath: string,
  newRootPath: string,
  configDirectory: string,
): Promise<void> {
  const oldConfigTypes = ["profile", "preset"];
  const zip = new AdmZip();
  for (const configType of oldConfigTypes) {
    if (fs.existsSync(`${oldRootPath}/${configType}s`)) {
      zip.addLocalFolder(`${oldRootPath}/${configType}s`, `${configType}s`);
    }
  }
  zip.writeZip(`${newRootPath}/profile_backup.zip`);
  for (const configType of oldConfigTypes) {
    async function recurseIntoFolder(currentPath) {
      const entries = await readdir(currentPath, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory()) {
          if (entry.name == "intech" || entry.name == "intechstudio") {
            // do nothing
          } else {
            await recurseIntoFolder(path.join(currentPath, entry.name));
          }
        } else if (entry.isFile() && path.extname(entry.name) === ".json") {
          await migrateProfileFileToCloud(
            path.join(currentPath, entry.name),
            configType,
            newRootPath,
            configDirectory,
          );
        }
      }
    }

    const relativeFolder = `${configType}s`;
    const fullOldPath = path.join(oldRootPath, relativeFolder);
    await recurseIntoFolder(fullOldPath);
    fs.rmdirSync(fullOldPath, { recursive: true });
  }
}

export async function loadConfigsFromDirectory(configPath, rootDirectory) {
  if (typeof configPath === "undefined" || configPath === "") {
    return [];
  }

  let path = configPath;

  // Create the folder if it does not exist
  if (!fs.existsSync(path)) fs.mkdirSync(path);
  if (!fs.existsSync(`${path}/${rootDirectory}`))
    fs.mkdirSync(`${path}/${rootDirectory}`);

  //Check for legacy folders
  if (fs.existsSync(`${path}/profiles`) || fs.existsSync(`${path}/presets`)) {
    await migrateToProfileCloud(path, path, rootDirectory);
  }

  let configs: any[] = [];

  const [stats] = await checkIfWritableDirectory(`${path}/${rootDirectory}`);

  if (stats.isDirectory) {
    const entries = await fs.promises.readdir(`${path}/${rootDirectory}`, {
      withFileTypes: true,
    });

    for (const entry of entries) {
      // Only read .json files. Skip subdirectories (e.g. a .git folder when the
      // configs folder is under source control) and other non-config files —
      // attempting to readFile a directory throws EISDIR and would abort the
      // whole load, leaving the user with no configs at all (issue #1392).
      if (!entry.isFile() || !entry.name.endsWith(".json")) {
        continue;
      }

      const file = entry.name;
      let filepath = path + "/" + rootDirectory + "/" + file;

      try {
        const data = await fs.promises.readFile(filepath, "utf-8");
        if (isJson(data)) {
          let obj = JSON.parse(data);
          if (obj.configType) {
            obj.fileName = file;
            // The time fields are never taken from a file's content: an older
            // editor may have written setFileModifiedAt into the file, and a
            // config sent back with it would be dated to that time.
            delete obj.setFileModifiedAt;
            delete obj.fileModifiedAt;
            // The file's own modified time, in milliseconds since the epoch.
            // Profile Cloud compares it with the cloud copy's time to decide
            // whether to upload the file.
            obj.fileModifiedAt = (await fs.promises.stat(filepath)).mtimeMs;

            //TODO: remove around 2024 summer, temporary map from localId to id
            if (!obj.id && obj.localId) {
              obj.id = obj.localId;
              delete obj.localId;
            }
            configs.push(obj);
          } else {
            log.info("JSON is not a grid config!");
          }
        } else {
          log.info("Not a file!");
        }
      } catch (e) {
        log.info(`Failed to read config file ${file}:`, e);
      }
    }
  } else {
    log.info("Not a directory!");
  }

  return configs;
}

export async function saveConfig(configPath, rootDirectory, config) {
  const dir = `${configPath}/${rootDirectory}`;

  // Profile Cloud passes setFileModifiedAt only when it writes the cloud
  // version of a config: the file then gets the cloud copy's time, so it does
  // not look newer than its cloud copy and is not uploaded straight back.
  // fileModifiedAt is the time the local list reported; a config sent back
  // with it is an ordinary edit and gets the time of this write. Neither is
  // part of the config, so neither goes into the file.
  const fileTime = config.setFileModifiedAt;
  delete config.setFileModifiedAt;
  delete config.fileModifiedAt;
  if (
    fileTime !== undefined &&
    (typeof fileTime !== "number" || !Number.isFinite(fileTime))
  ) {
    throw new Error(`setFileModifiedAt is not a time: ${String(fileTime)}`);
  }

  if (!fs.existsSync(dir)) await fs.promises.mkdir(dir, { recursive: true });

  if (!config.id) {
    config.id = uuidv4();
  }

  const nameBase = config.name || `New local ${config.configType}`;
  const oldFileName = config.fileName;

  // Try the bare name first; only fall back to a numbered variant on an
  // actual collision with a DIFFERENT file (excluded via the fileName !==
  // oldFileName check so editing a config never "collides" with itself).
  let fileName = `${nameBase}.json`;
  let counter = 1;
  while (fileName !== oldFileName && fs.existsSync(`${dir}/${fileName}`)) {
    counter++;
    fileName = `${nameBase} ${counter}.json`;
  }

  if (!config.name) {
    config.name = counter > 1 ? `${nameBase} ${counter}` : nameBase;
  }
  config.fileName = fileName;

  const renamed = oldFileName && oldFileName !== fileName;
  try {
    const content = JSON.stringify(config, null, 4);
    if (fileTime === undefined) {
      if (renamed) {
        // Renaming an existing file: move it in one atomic step so the old
        // and new paths are never simultaneously on disk, then write the
        // updated content. Writing a new file and deleting the old one left
        // a window where a concurrent directory scan (e.g. several renames
        // saving in parallel) could see, then fail to read, a file that only
        // existed for an instant.
        await fs.promises.rename(`${dir}/${oldFileName}`, `${dir}/${fileName}`);
      }
      await fs.promises.writeFile(`${dir}/${fileName}`, content);
    } else {
      // The cloud version goes straight to the new name, and only then is
      // the old name removed. Moving the old file first would list its old
      // content and old time under the new name for a moment, and backup
      // could upload that content just before the cloud version lands.
      await writeFileWithTime(dir, fileName, content, fileTime);
      if (renamed) {
        await fs.promises.rm(`${dir}/${oldFileName}`, { force: true });
      }
    }
    console.log("Saved!");
  } catch (err) {
    console.log("Error:", err);
    throw err;
  }
}

// Writes the file with the given modified time (milliseconds since the
// epoch). The content and the time go to a hidden temporary file first, which
// is then moved into place, so the folder watcher never sees the file with
// the time of the write.
async function writeFileWithTime(
  dir: string,
  fileName: string,
  content: string,
  time: number,
) {
  const target = `${dir}/${fileName}`;
  const temporary = `${dir}/.${fileName}.${process.pid}.tmp`;
  try {
    await fs.promises.writeFile(temporary, content);
    // Half a millisecond more: the time in seconds is not exact as a
    // double and is cut down to whole microseconds when set, so without it
    // the file often reads back 1 ms before the time asked for.
    const seconds = (time + 0.5) / 1000;
    await fs.promises.utimes(temporary, seconds, seconds);
    await fs.promises.rename(temporary, target);
  } catch (err) {
    await fs.promises.rm(temporary, { force: true });
    throw err;
  }
}

export async function deleteConfig(configPath, configFolder, config) {
  const path = configPath;
  log.info("deleteConfig");

  await fs.promises
    .rm(`${path}/${configFolder}/${config.fileName}`)
    .catch((err) => {
      throw err;
    });

  return { ok: true };
}

function isJson(str) {
  try {
    JSON.parse(str);
  } catch (e) {
    return false;
  }
  return true;
}

async function getDateOfModify(filepath) {
  // Get the modif date of selected file
  const dateObject = await fs.promises
    .stat(filepath)
    .then((stats) => {
      // print file last modified date
      return { modifiedAt: stats.mtime, createdAt: stats.ctime };
    })
    .catch((err) => console.warn("get date modify", err));

  return dateObject;
}
