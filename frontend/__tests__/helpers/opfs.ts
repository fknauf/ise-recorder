/**
 * Delete everything in the origin private file system, so that no recording a test made is
 * still there for the next one to find.
 */
export async function wipeOpfs() {
  const rootDir = await navigator.storage.getDirectory();
  for await (const key of rootDir.keys()) {
    await rootDir.removeEntry(key, { recursive: true });
  }
}

/**
 * Put a file where the app keeps a recording's tracks: recordings/<recording>/<filename> in
 * the origin private file system.
 *
 * Written with the browser's own API rather than through the app's helpers, so a test that
 * sets up storage this way does not break when those helpers are renamed or merged. The
 * layout itself cannot change so easily: lecturers' recordings are already stored in it.
 */
export async function writeRecordingFile(recording: string, filename: string, content: string) {
  const rootDir = await navigator.storage.getDirectory();
  const recordingsDir = await rootDir.getDirectoryHandle("recordings", { create: true });
  const recordingDir = await recordingsDir.getDirectoryHandle(recording, { create: true });
  const file = await recordingDir.getFileHandle(filename, { create: true });
  const stream = await file.createWritable();
  await stream.write(content);
  await stream.close();
}
