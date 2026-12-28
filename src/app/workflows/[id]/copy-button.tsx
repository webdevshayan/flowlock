"use client";

/**
 * "copy" text button: writes the given text to the clipboard and flashes a
 * tiny confirmation. Clipboard API only — no images, no icons.
 */

import { useState } from "react";

interface Props {
  text: string;
  label?: string;
}

export default function CopyButton({ text, label = "copy" }: Props) {
  const [copied, setCopied] = useState(false);

  async function onClick(): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  }

  return (
    <button type="button" className="text-button" onClick={onClick}>
      {copied ? "copied" : label}
    </button>
  );
}
