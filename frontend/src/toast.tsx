// A short message at the bottom of the window ("Copied"), for actions that
// leave nothing else to see. showToast works from anywhere.

import { useEffect, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";

let current: { key: number; text: string } | null = null;
let nextKey = 0;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

function set(value: typeof current) {
  current = value;
  listeners.forEach((listener) => listener());
}

export function showToast(text: string) {
  set({ key: ++nextKey, text });
}

/** Run something that can fail, and say so when it does. */
export function report(work: Promise<unknown>) {
  work.catch((error) => showToast((error as Error).message || "Something went wrong."));
}

export async function copyText(text: string, message = "Copied") {
  try {
    await navigator.clipboard.writeText(text);
    showToast(message);
  } catch {
    showToast("Couldn’t copy: the clipboard isn’t available.");
  }
}

/** Copy a picture (e.g. a lecture slide) so it can be pasted into a document. */
export async function copyImage(url: string) {
  try {
    // The promise goes in directly: Safari only allows a copy that starts
    // within the click.
    const png = fetch(url).then((response) => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response.blob();
    });
    await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
    showToast("Image copied");
  } catch {
    showToast("Couldn’t copy the image.");
  }
}

export function ToastHost() {
  const toast = useSyncExternalStore(subscribe, () => current);
  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => set(null), 2600);
    return () => window.clearTimeout(timer);
  }, [toast]);
  return createPortal(
    <div role="status">{toast && <div className="toast" key={toast.key}>{toast.text}</div>}</div>,
    document.body,
  );
}
