"use client";

import clsx from "clsx";
import { Upload } from "lucide-react";
import { useRef, useState } from "react";

type Props = {
  onFiles: (files: File[]) => void;
  accept: string;
  title: string;
  hint: string;
  disabled?: boolean;
};

export function Dropzone({ onFiles, accept, title, hint, disabled }: Props) {
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);

  return (
    <div
      onDragOver={(e) => {
        e.preventDefault();
        if (!disabled) setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        if (!disabled) onFiles([...e.dataTransfer.files]);
      }}
      className={clsx(
        "rounded-lg border-2 border-dashed px-6 py-8 text-center transition-colors",
        over ? "border-accent bg-teal-50" : "border-line bg-white",
        disabled && "opacity-60",
      )}
    >
      <Upload className="mx-auto size-6 text-zinc-400" aria-hidden />
      <p className="mt-2 font-medium">{title}</p>
      <p className="mt-1 text-xs text-muted">{hint}</p>
      <input
        ref={input}
        type="file"
        multiple
        accept={accept}
        className="sr-only"
        disabled={disabled}
        onChange={(e) => {
          onFiles([...(e.target.files ?? [])]);
          e.target.value = "";
        }}
      />
      <button
        type="button"
        disabled={disabled}
        onClick={() => input.current?.click()}
        className="mt-3 inline-flex h-8 items-center rounded-md border border-line bg-white px-3 text-xs font-medium hover:bg-zinc-50"
      >
        Browse files
      </button>
    </div>
  );
}
