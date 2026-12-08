import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { commands } from "vitest/browser";
import { BrowserStorageSection } from "@/lib/components/BrowserStorageSection";
import { useActiveRecording } from "@/lib/hooks/useActiveRecording";
import { AppStoreProvider, useAppStore } from "@/lib/hooks/useAppStore";
import { useBrowserStorage } from "@/lib/hooks/useBrowserStorage";
import { useReupload } from "@/lib/hooks/useReupload";
import { AppStoreState } from "@/lib/store/store";
import { RecordingFileList } from "@/lib/utils/browserStorage";
import { gatherRecordingsList } from "@/lib/utils/browserStorage";
import { showError } from "@/lib/utils/notifications";
import { ServerEnv } from "@/lib/utils/serverEnv";
import { ExpandedSection, SECTION_ID } from "../helpers/ExpandedSection";
import { MantineTestProvider } from "../helpers/mantine";
import { wipeOpfs, writeRecordingFile } from "../helpers/opfs";
import { aServerEnv } from "../helpers/serverEnv";

vi.mock("@/lib/hooks/useActiveRecording");
vi.mock("@/lib/hooks/useBrowserStorage");
vi.mock("@/lib/hooks/useReupload");
// Only the list the store reads when it mounts is set per test. The rest is the real module on
// the browser's real storage, so the download tests see what the page does with a file rather
// than which helper it calls to read it, and a reshuffle of those helpers does not break them.
vi.mock(import("@/lib/utils/browserStorage"), async (importOriginal) => ({
  ...(await importOriginal()),
  gatherRecordingsList: vi.fn(),
}));
vi.mock("@/lib/utils/notifications");

const mockServerEnv = vi.fn<() => ServerEnv>();
vi.mock("@/lib/hooks/useServerEnv", () => ({
  useServerEnv: () => mockServerEnv(),
}));

// Only the two fields the card decides on. An anonymous deployment by default, which never
// needs a sign-in, so the tests that are not about the session are not affected by it.
const mockSession = vi.fn<() => { authRequired: boolean; isAuthenticated: boolean }>();
vi.mock("@/lib/components/SessionProvider", () => ({
  useAppSession: () => mockSession(),
}));

// Progress of running re-uploads by recording name, as the store would hold it. What the
// upload does is useReupload's business, in useReupload.test.tsx; this fake only answers
// for one card at a time the way the hook does, and records which recording was sent.
let reuploadProgress = new Map<string, number>();
const reupload = vi.fn();

// Controls are found by test id rather than by label, so rewording a button does not break
// the tests that are about what it does. The download buttons are still checked for the
// file name and size they show, since that is content rather than wording.
const removeButton = (card: HTMLElement) => within(card).getByTestId("bs-btn-delete");
const reuploadButton = (card: HTMLElement) => within(card).getByTestId("bs-btn-reupload");
const uploadingIndicator = (card: HTMLElement) => within(card).getByTestId("bs-ind-uploading");
const downloadButtons = (card: HTMLElement) => within(card).getAllByTestId("bs-btn-download");

let store: AppStoreState;

/**
 * Hands the store out so a test can mark recordings as unstreamed. Published from an effect
 * rather than during render: assigning to a variable outside the component is a side effect,
 * and doing it in the render body is a lint error.
 */
function StoreHandle() {
  const state = useAppStore((s) => s);

  useEffect(() => {
    store = state;
  }, [state]);

  return null;
}

/**
 * Render the section open, the way the home page's accordion holds it, under a real store.
 *
 * The store is where the section learns which recordings never made it to the backend.
 * Everything else comes from the hooks mocked above, so the store's serverEnv is never read.
 *
 * The provider looks at browser storage when it mounts, and the answer reaches the store
 * after render has returned. Waiting for it here keeps that update out of the tests, which
 * would otherwise see it land at some random point, outside act.
 */
async function renderSection() {
  render(
    <MantineTestProvider>
      <AppStoreProvider serverEnv={aServerEnv()}>
        <StoreHandle />
        <ExpandedSection>
          <BrowserStorageSection id={SECTION_ID} />
        </ExpandedSection>
      </AppStoreProvider>
    </MantineTestProvider>,
  );

  // the quota comes from the same look at storage, and is undefined until it has landed
  await waitFor(() => expect(store.quota).toBeDefined());
}

beforeEach(async () => {
  // the list of unstreamed recordings is persisted
  localStorage.clear();
  // the provider looks at browser storage when it mounts. The store keeps only unstreamed
  // recordings that are still in the browser, so a test that marks some has to list them here.
  navigator.storage.estimate = vi.fn().mockResolvedValue({ quota: 10 * 2 ** 30, usage: 0 });
  vi.mocked(gatherRecordingsList).mockResolvedValue([]);

  // no backend by default: the tests below that predate the re-upload count buttons, and
  // a deployment without a server offers nothing to upload to
  mockServerEnv.mockReturnValue(aServerEnv());
  mockSession.mockReturnValue({ authRequired: false, isAuthenticated: false });
  reuploadProgress = new Map();
  vi.mocked(useReupload).mockImplementation((recordingName) => ({
    isUploading: reuploadProgress.has(recordingName),
    progress: reuploadProgress.get(recordingName),
    reupload: async () => reupload(recordingName),
  }));

  // every file the tests list is really there, holding its own path, so a download shows
  // which file it read
  for (const { name, files } of RECORDINGS) {
    for (const file of files) {
      await writeRecordingFile(name, file.name, contentOf(name, file.name));
    }
  }

  // A page hands data it holds to the browser by clicking a link with a download attribute:
  // Mantine's DownloadTrigger does, and so did the helper before it. The tests watch for that
  // click instead of for how the component gets there, and swallow it so that they leave no
  // real downloads behind. The one test about what reaches the browser lets it through.
  downloads = [];
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    const fileName = this.download;
    // read at once: the page revokes the link's address soon after the click
    downloads.push(
      fetch(this.href)
        .then((response) => response.text())
        .then((content) => ({ fileName, content })),
    );
  });
});

afterEach(async () => {
  // Unmount first. testing-library's own cleanup runs only after this hook, and a section left
  // mounted while the wipe waits on storage gets its transitions' timers firing outside act.
  cleanup();
  await wipeOpfs();
});

/** What each recording's file holds in these tests: its own path. */
const contentOf = (recording: string, file: string) => `${recording}/${file}`;

/** A download of one of the recordings' files, as the browser would get it. */
const downloadOf = (recording: string, file: string): Download => ({
  fileName: file,
  content: contentOf(recording, file),
});

interface Download {
  fileName: string;
  content: string;
}

/** Downloads the page has started and not yet been checked for, oldest first. */
let downloads: Promise<Download>[] = [];

/**
 * The download the last click started, once its file has been read. Fails if that click
 * started none, or more than one.
 *
 * The file is read inside waitFor, as testing-library's waiting keeps React from warning
 * about the button settling back from loading in the meantime.
 */
async function theDownload() {
  const download = await waitFor(async () => {
    expect(downloads).toHaveLength(1);
    return await downloads[0];
  });
  downloads.splice(0);
  return download;
}

const MiB = 2 ** 20;

/** Two recordings in the browser's storage, one of them with every kind of track. */
const RECORDINGS: RecordingFileList[] = [
  {
    name: "FOO_2025-12-11T213822.748Z",
    files: [
      {
        name: "stream.webm",
        size: 1.23 * MiB,
      },
    ],
  },
  {
    name: "BAR_2025-12-11T214230.418Z",
    files: [
      {
        name: "stream.webm",
        size: 2.34 * MiB,
      },
      {
        name: "overlay.webm",
        size: 3.45 * MiB,
      },
      {
        name: "audio-0.webm",
        size: undefined,
      },
    ],
  },
];

test("BrowserStorageSection displays recordings and reacts to clicks", async () => {
  const recordings = RECORDINGS;

  const onRemove = vi.fn();

  vi.mocked(useActiveRecording).mockReturnValue({
    state: "idle",
  });

  vi.mocked(useBrowserStorage).mockReturnValue({
    quota: undefined,
    usage: undefined,
    savedRecordings: recordings,
    removeSavedRecording: onRemove,
  });

  const user = userEvent.setup();

  await renderSection();

  const srCards = await screen.findAllByTestId("bs-card-recording");

  expect(srCards.length).toBe(2);

  expect(srCards[0]).toHaveTextContent("FOO_2025-12-11T213822.748Z");
  expect(srCards[1]).toHaveTextContent("BAR_2025-12-11T214230.418Z");

  // one download per file and a remove button, and nothing else: no backend, no re-upload
  expect(within(srCards[0]).getAllByRole("button")).toHaveLength(2);
  const fooDownloads = downloadButtons(srCards[0]);
  expect(fooDownloads).toHaveLength(1);
  expect(fooDownloads[0]).toHaveTextContent("stream.webm (1.23 MiB)");

  await user.click(fooDownloads[0]);
  expect(await theDownload()).toEqual(downloadOf("FOO_2025-12-11T213822.748Z", "stream.webm"));
  await user.click(removeButton(srCards[0]));
  expect(onRemove).toHaveBeenLastCalledWith("FOO_2025-12-11T213822.748Z");

  expect(within(srCards[1]).getAllByRole("button")).toHaveLength(4);
  const barDownloads = downloadButtons(srCards[1]);
  expect(barDownloads).toHaveLength(3);
  expect(barDownloads[0]).toHaveTextContent("stream.webm (2.34 MiB)");
  expect(barDownloads[1]).toHaveTextContent("overlay.webm (3.45 MiB)");
  expect(barDownloads[2]).toHaveTextContent("audio-0.webm");

  await user.click(barDownloads[0]);
  expect(await theDownload()).toEqual(downloadOf("BAR_2025-12-11T214230.418Z", "stream.webm"));
  await user.click(barDownloads[1]);
  expect(await theDownload()).toEqual(downloadOf("BAR_2025-12-11T214230.418Z", "overlay.webm"));
  await user.click(barDownloads[2]);
  expect(await theDownload()).toEqual(downloadOf("BAR_2025-12-11T214230.418Z", "audio-0.webm"));
  await user.click(removeButton(srCards[1]));
  expect(onRemove).toHaveBeenLastCalledWith("BAR_2025-12-11T214230.418Z");
});

test("BrowserStorageSection is empty when there are no recordings", async () => {
  vi.mocked(useActiveRecording).mockReturnValue({
    state: "idle",
  });

  vi.mocked(useBrowserStorage).mockReturnValue({
    quota: undefined,
    usage: undefined,
    savedRecordings: [],
    removeSavedRecording: vi.fn(),
  });

  await renderSection();

  const srCards = await screen.queryAllByTestId("bs-card-recording");

  expect(srCards.length).toBe(0);
});

test("BrowserStorageSection disables buttons for the active recording", async () => {
  const recordings = RECORDINGS;

  const onRemove = vi.fn();

  vi.mocked(useActiveRecording).mockReturnValue({
    state: "recording",
    name: "BAR_2025-12-11T214230.418Z",
    stop: vi.fn(),
  });

  vi.mocked(useBrowserStorage).mockReturnValue({
    quota: undefined,
    usage: undefined,
    savedRecordings: recordings,
    removeSavedRecording: onRemove,
  });

  const user = userEvent.setup();

  await renderSection();

  const srCards = await screen.findAllByTestId("bs-card-recording");

  expect(srCards.length).toBe(2);

  expect(srCards[0]).toHaveTextContent("FOO_2025-12-11T213822.748Z");
  expect(srCards[1]).toHaveTextContent("BAR_2025-12-11T214230.418Z");

  const fooDownloads = downloadButtons(srCards[0]);
  expect(fooDownloads).toHaveLength(1);
  expect(fooDownloads[0]).toBeEnabled();
  expect(removeButton(srCards[0])).toBeEnabled();

  await user.click(fooDownloads[0]);
  expect(await theDownload()).toEqual(downloadOf("FOO_2025-12-11T213822.748Z", "stream.webm"));
  await user.click(removeButton(srCards[0]));
  expect(onRemove).toHaveBeenLastCalledWith("FOO_2025-12-11T213822.748Z");

  const barDownloads = downloadButtons(srCards[1]);
  expect(barDownloads).toHaveLength(3);
  for (const download of barDownloads) {
    expect(download).toBeDisabled();
  }
  expect(removeButton(srCards[1])).toBeDisabled();

  onRemove.mockClear();

  for (const download of barDownloads) {
    await user.click(download);
  }
  expect(downloads).toHaveLength(0);
  await user.click(removeButton(srCards[1]));
  expect(onRemove).not.toHaveBeenCalled();
});

// --- manual re-upload ------------------------------------------------------
//
// For a recording whose live upload did not make it to the server, the local copy can be
// sent again. What the upload itself does is useReupload's business, in useReupload.test.tsx;
// this is where the button appears and when it can be pressed.

const TWO_RECORDINGS: RecordingFileList[] = [
  { name: "FOO_2025-12-11T213822.748Z", files: [{ name: "stream.webm", size: 2 ** 20 }] },
  { name: "BAR_2025-12-11T214230.418Z", files: [{ name: "stream.webm", size: 2 ** 20 }] },
];

async function renderWithBackend(
  activeRecording: ReturnType<typeof useActiveRecording> = { state: "idle" },
  removeSavedRecording: (name: string) => Promise<void> = vi.fn(),
  recordings: RecordingFileList[] = TWO_RECORDINGS,
) {
  mockServerEnv.mockReturnValue(aServerEnv({ apiUrl: "https://record.example.edu" }));
  vi.mocked(useActiveRecording).mockReturnValue(activeRecording);
  vi.mocked(useBrowserStorage).mockReturnValue({
    quota: undefined,
    usage: undefined,
    savedRecordings: recordings,
    removeSavedRecording,
  });
  vi.mocked(gatherRecordingsList).mockResolvedValue(recordings);

  await renderSection();

  return screen.getAllByTestId("bs-card-recording");
}

test("with a backend, every saved recording can be re-uploaded", async () => {
  const cards = await renderWithBackend();

  await userEvent.click(reuploadButton(cards[1]));

  expect(reupload).toHaveBeenCalledExactlyOnceWith("BAR_2025-12-11T214230.418Z");
  expect(reuploadButton(cards[0])).toBeEnabled();
});

test("without a backend, nothing is offered for re-upload", async () => {
  vi.mocked(useActiveRecording).mockReturnValue({ state: "idle" });
  vi.mocked(useBrowserStorage).mockReturnValue({
    quota: undefined,
    usage: undefined,
    savedRecordings: TWO_RECORDINGS,
    removeSavedRecording: vi.fn(),
  });

  await renderSection();

  expect(screen.queryByTestId("bs-btn-reupload")).toBeNull();
});

test("the recording that is being made cannot be re-uploaded", async () => {
  // its files are still being written, so the upload would send half a recording
  const cards = await renderWithBackend({
    state: "recording",
    name: "BAR_2025-12-11T214230.418Z",
    stop: vi.fn(),
  });

  expect(reuploadButton(cards[1])).toBeDisabled();
  expect(reuploadButton(cards[0])).toBeEnabled();
});

test("nothing can be re-uploaded while signed out of a deployment that requires sign-in", async () => {
  // the server would turn every chunk away, so the button could only lead to an error
  mockSession.mockReturnValue({ authRequired: true, isAuthenticated: false });

  const cards = await renderWithBackend();

  for (const card of cards) {
    expect(reuploadButton(card)).toBeDisabled();
    await userEvent.click(reuploadButton(card));
  }
  expect(reupload).not.toHaveBeenCalled();
});

test("a signed-in user can re-upload in a deployment that requires sign-in", async () => {
  mockSession.mockReturnValue({ authRequired: true, isAuthenticated: true });

  const cards = await renderWithBackend();

  await userEvent.click(reuploadButton(cards[0]));
  expect(reupload).toHaveBeenCalledExactlyOnceWith("FOO_2025-12-11T213822.748Z");
});

// While its re-upload runs, a card shows the progress in place of the buttons that act on
// the local copy, so there is nothing to press twice and nothing to remove from under it.

test("a recording cannot be re-uploaded again while its re-upload is running", async () => {
  // a second press would upload into the same directory the first one is writing to, and
  // schedule a second job for it
  reuploadProgress = new Map([["BAR_2025-12-11T214230.418Z", 0]]);

  const cards = await renderWithBackend();

  expect(within(cards[1]).queryByTestId("bs-btn-reupload")).toBeNull();
  expect(uploadingIndicator(cards[1])).toBeVisible();

  // only that recording: the others can go up in the meantime
  await userEvent.click(reuploadButton(cards[0]));
  expect(reupload).toHaveBeenCalledExactlyOnceWith("FOO_2025-12-11T213822.748Z");
});

test("a running re-upload shows how far it has got", async () => {
  reuploadProgress = new Map([["BAR_2025-12-11T214230.418Z", 42]]);

  const cards = await renderWithBackend();

  expect(within(uploadingIndicator(cards[1])).getByRole("progressbar")).toHaveAttribute(
    "aria-valuenow",
    "42",
  );
  expect(within(cards[0]).queryByTestId("bs-ind-uploading")).toBeNull();
});

test("a recording cannot be removed while its re-upload is running", async () => {
  // the upload reads the local files as it goes, so they have to outlive it
  reuploadProgress = new Map([["BAR_2025-12-11T214230.418Z", 42]]);
  const onRemove = vi.fn();

  const cards = await renderWithBackend({ state: "idle" }, onRemove);

  expect(within(cards[1]).queryByTestId("bs-btn-delete")).toBeNull();

  // only that recording: the others can be removed in the meantime
  await userEvent.click(removeButton(cards[0]));
  expect(onRemove).toHaveBeenCalledExactlyOnceWith("FOO_2025-12-11T213822.748Z");
});

test("the downloads stay available while a re-upload is running", async () => {
  // they read the same local files the upload does, which is harmless
  reuploadProgress = new Map([["BAR_2025-12-11T214230.418Z", 42]]);

  const cards = await renderWithBackend();

  const [download] = downloadButtons(cards[1]);
  expect(download).toBeEnabled();
  await userEvent.click(download);
  expect(await theDownload()).toEqual(downloadOf("BAR_2025-12-11T214230.418Z", "stream.webm"));
});

test("a card keeps its height while its re-upload runs", async () => {
  // the progress takes the place of two buttons, and a card that shrank and grew around it
  // would shift every card after it in the row.
  //
  // Measured with the card alone in its section, once idle and once uploading. Side by side,
  // the section stretches every card in a row to the tallest, and the card stretches its
  // content with it, so two cards next to each other would agree whatever their content.
  const recording = TWO_RECORDINGS[1];

  const cardHeight = async () => {
    await renderWithBackend({ state: "idle" }, vi.fn(), [recording]);
    const height = screen.getByTestId("bs-card-recording").getBoundingClientRect().height;
    cleanup();
    return height;
  };

  const idle = await cardHeight();
  reuploadProgress = new Map([[recording.name, 42]]);
  const uploading = await cardHeight();

  expect(uploading).toBe(idle);
});

// --- deleting a recording that never reached the backend -------------------
//
// When a recording's live upload broke off, the copy in the browser may be the only one, and
// deleting it loses the lecture. The section asks first for those recordings, and only for
// those: deleting a recording that did reach the backend goes through without a question, as
// in the tests above.

const dialog = () => screen.getByRole("dialog");
const confirmButton = () => within(dialog()).getByTestId("bs-btn-deleteconfirm");
const cancelButton = () => within(dialog()).getByTestId("bs-btn-deletecancel");

/** Presses a card's remove button and waits for the dialog, which fades in rather than appearing at once. */
async function askToDelete(card: HTMLElement) {
  await userEvent.click(removeButton(card));
  await screen.findByRole("dialog");
}

/** renderWithBackend, with these recordings marked as not streamed to the backend. */
async function renderWithUnstreamed(unstreamed: string[], removeSavedRecording = vi.fn()) {
  const cards = await renderWithBackend({ state: "idle" }, removeSavedRecording);

  act(() => {
    for (const name of unstreamed) {
      store.markUnstreamed(name);
    }
  });

  return cards;
}

test("deleting a recording that never reached the backend asks first and deletes nothing", async () => {
  const onRemove = vi.fn();
  const cards = await renderWithUnstreamed(["BAR_2025-12-11T214230.418Z"], onRemove);

  await askToDelete(cards[1]);

  // the dialog names the recording, so the lecturer can tell which one they are about to lose
  expect(within(dialog()).getByText(/BAR_2025-12-11T214230.418Z/)).toBeInTheDocument();
  expect(onRemove).not.toHaveBeenCalled();
});

test("confirming deletes that one recording and closes the dialog", async () => {
  const onRemove = vi.fn();
  const cards = await renderWithUnstreamed(
    ["FOO_2025-12-11T213822.748Z", "BAR_2025-12-11T214230.418Z"],
    onRemove,
  );

  await askToDelete(cards[1]);
  await userEvent.click(confirmButton());

  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(onRemove).toHaveBeenCalledExactlyOnceWith("BAR_2025-12-11T214230.418Z");
});

test("the dialog starts on Cancel, so a stray Enter keeps the recording", async () => {
  const onRemove = vi.fn();
  const cards = await renderWithUnstreamed(["BAR_2025-12-11T214230.418Z"], onRemove);

  await askToDelete(cards[1]);
  await waitFor(() => expect(cancelButton()).toHaveFocus());
  await userEvent.keyboard("{Enter}");

  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(onRemove).not.toHaveBeenCalled();
});

test.each([
  ["cancelling", () => userEvent.click(cancelButton())],
  ["escape", () => userEvent.keyboard("{Escape}")],
])("%s closes the dialog, deletes nothing, and the next delete asks again", async (_, backOut) => {
  const onRemove = vi.fn();
  const cards = await renderWithUnstreamed(["BAR_2025-12-11T214230.418Z"], onRemove);

  await askToDelete(cards[1]);
  await backOut();

  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(onRemove).not.toHaveBeenCalled();

  // backing out once is not an answer for next time
  await askToDelete(cards[1]);
  expect(within(dialog()).getByText(/BAR_2025-12-11T214230.418Z/)).toBeInTheDocument();
  expect(onRemove).not.toHaveBeenCalled();
});

test("recordings that did reach the backend are still deleted without a question", async () => {
  // the question is about that one recording, not about every card next to it
  const onRemove = vi.fn();
  const cards = await renderWithUnstreamed(["BAR_2025-12-11T214230.418Z"], onRemove);

  await userEvent.click(removeButton(cards[0]));

  expect(screen.queryByRole("dialog")).toBeNull();
  expect(onRemove).toHaveBeenCalledExactlyOnceWith("FOO_2025-12-11T213822.748Z");
});

test("a recording that has since been re-uploaded is deleted without a question", async () => {
  // the backend has it now, so the browser's copy is no longer the only one
  const onRemove = vi.fn();
  const cards = await renderWithUnstreamed(["BAR_2025-12-11T214230.418Z"], onRemove);

  act(() => store.signalManualUploadFinished("BAR_2025-12-11T214230.418Z", true));
  await userEvent.click(removeButton(cards[1]));

  expect(screen.queryByRole("dialog")).toBeNull();
  expect(onRemove).toHaveBeenCalledExactlyOnceWith("BAR_2025-12-11T214230.418Z");
});

// --- failures the lecturer has to hear about ---------------------------------

test("a confirmed delete that fails is reported", async () => {
  // the dialog is gone by then, so a toast is the only place left to say so
  const failure = new DOMException("the file is open elsewhere", "NoModificationAllowedError");
  const cards = await renderWithUnstreamed(
    ["BAR_2025-12-11T214230.418Z"],
    vi.fn().mockRejectedValue(failure),
  );

  await askToDelete(cards[1]);
  await userEvent.click(confirmButton());

  await waitFor(() =>
    expect(showError).toHaveBeenCalledWith(
      expect.stringContaining("BAR_2025-12-11T214230.418Z"),
      failure,
    ),
  );
});

test("a download that fails is reported", async () => {
  const cards = await renderWithBackend();
  // deleted from another tab since the list was read, say
  await wipeOpfs();

  await userEvent.click(downloadButtons(cards[0])[0]);

  await waitFor(() =>
    expect(showError).toHaveBeenCalledWith(
      expect.stringContaining("stream.webm"),
      expect.objectContaining({ name: "NotFoundError" }),
    ),
  );
  expect(downloads).toHaveLength(0);
});

test("a download hands the file to the browser under its own name", async () => {
  vi.mocked(HTMLAnchorElement.prototype.click).mockRestore();
  const cards = await renderWithBackend();
  const [button] = downloadButtons(cards[0]);

  const listening = commands.listenForFileDownload();
  await userEvent.click(button);
  await waitFor(() => expect(button).not.toHaveAttribute("data-loading"));
  // the browser reports the download on its own time, which the button's spinner takes to fade
  const download = await act(() => listening);

  expect(download.suggestedFilename).toBe("stream.webm");
  expect(download.content).toBe(contentOf("FOO_2025-12-11T213822.748Z", "stream.webm"));
});

test("a download shows that it is reading the file, and is not started twice", async () => {
  // A long recording takes a moment to read out of browser storage. Held up here where the
  // browser hands the file over, which is the only way to read one from there.
  const { promise, resolve } = Promise.withResolvers<File>();
  const read = vi.spyOn(FileSystemFileHandle.prototype, "getFile").mockReturnValue(promise);
  const cards = await renderWithBackend();
  const [download] = downloadButtons(cards[0]);

  await userEvent.click(download);
  await waitFor(() => expect(download).toHaveAttribute("data-loading"));
  await userEvent.click(download);

  resolve(new File(["1234"], "stream.webm"));
  await waitFor(() => expect(download).not.toHaveAttribute("data-loading"));
  expect(await theDownload()).toEqual({ fileName: "stream.webm", content: "1234" });
  expect(read).toHaveBeenCalledOnce();
});

test("a delete without a question that fails is reported", async () => {
  // a recording that did reach the backend is deleted straight away, with no dialog to come
  // back to, so the toast is the only word the lecturer gets that it is still there
  const failure = new DOMException("the file is open elsewhere", "NoModificationAllowedError");
  const cards = await renderWithUnstreamed([], vi.fn().mockRejectedValue(failure));

  await userEvent.click(removeButton(cards[0]));

  await waitFor(() =>
    expect(showError).toHaveBeenCalledWith(
      expect.stringContaining("FOO_2025-12-11T213822.748Z"),
      failure,
    ),
  );
});
