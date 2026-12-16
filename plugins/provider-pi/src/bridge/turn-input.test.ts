import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  turnStartParamsSchema,
  type PromptInput,
} from "@get-bb/plugin-sdk/provider-bridge";
import { expect, it } from "vitest";
import {
  MAX_INLINE_IMAGE_BYTES,
  extractPiPromptInput,
  type PiPromptImageReader,
} from "./turn-input.js";

function selectedSkillMention(
  name: string,
  start: number,
  source: "command" | "skill" = "skill",
  trigger: "/" | "$" = "/",
) {
  return {
    start,
    end: start + name.length + 1,
    resource: {
      kind: "command" as const,
      trigger,
      name,
      source,
      origin: "user" as const,
      label: name,
      argumentHint: null,
    },
  };
}

async function extractText(
  input: PromptInput[],
): Promise<string | undefined> {
  return (await extractPiPromptInput(input))?.text;
}

/** The bytes of one picture, the way a host that can read its own attachments
 * answers. */
function readerFor(
  bytes: Uint8Array,
  mimeType = "image/png",
): PiPromptImageReader {
  return { read: async () => ({ bytes, mimeType }) };
}

it("preserves local file paths with and without text", async () => {
  const path = "/workspace/notes.md";
  const marker = `[Attached file "notes.md": ${path}]`;
  const file = {
    type: "localFile" as const,
    path,
    name: "notes.md",
    sizeBytes: 6,
    mimeType: "text/markdown",
  };

  expect(
    await extractText([
      { type: "text", text: "Read this file.", mentions: [] },
      file,
    ]),
  ).toBe(`Read this file.\n${marker}`);
  expect(await extractText([file])).toBe(marker);
});

// The shape pc-tenant#2013 measured: bb hands the bridge a project attachment
// as a stored NAME and the model was told a file name. A host that can read its
// own attachments answers here, and the picture is inlined as the prompt part
// the image was always meant to be.
it("inlines a project attachment the host can read", async () => {
  const bytes = Buffer.from("fake png data");
  const extracted = await extractPiPromptInput(
    [
      { type: "text", text: "Describe this.", mentions: [] },
      {
        type: "localImage",
        path: "screenshot-1797461769670-fsla10.png",
        name: "screenshot.png",
        sizeBytes: bytes.byteLength,
        mimeType: "image/png",
      },
    ],
    readerFor(bytes),
  );

  expect(extracted).toEqual({
    text: "Describe this.",
    images: [
      {
        type: "image",
        data: bytes.toString("base64"),
        mimeType: "image/png",
      },
    ],
  });
});

it("inlines an image URL the host may fetch", async () => {
  const bytes = Buffer.from("fetched png");
  const extracted = await extractPiPromptInput(
    [{ type: "image", url: "https://bb.example/api/v1/projects/p/attachments/content?path=a.png" }],
    {
      read: async (part) => {
        expect(part.type).toBe("image");
        return { bytes, mimeType: "image/png" };
      },
    },
  );

  expect(extracted?.images).toEqual([
    { type: "image", data: bytes.toString("base64"), mimeType: "image/png" },
  ]);
  expect(extracted?.text).toBe("");
});

// A host that cannot read the picture says WHY, and the model is told the
// picture did not arrive: a note that only repeated the name is what made an
// agent answer as if it had seen nothing at all.
it("tells the model why a picture did not come through", async () => {
  const input: PromptInput = {
    type: "localImage",
    path: "screenshot-1797461769670-fsla10.png",
    name: "screenshot.png",
  };
  const extracted = await extractPiPromptInput([input], {
    read: async () => ({ reason: "it lives under this server's data dir." }),
  });

  expect(extracted?.images).toEqual([]);
  expect(extracted?.text).toBe(
    `[Attached image "screenshot.png" did not come through: it lives under this server's data dir. Tell them it did not arrive and ask them to send it again.]`,
  );
});

it("names a picture over the inline cap instead of dropping it", async () => {
  const bytes = new Uint8Array(MAX_INLINE_IMAGE_BYTES + 1);
  const extracted = await extractPiPromptInput(
    [
      {
        type: "localImage",
        path: "huge.png",
        name: "huge.png",
        mimeType: "image/png",
      },
    ],
    readerFor(bytes),
  );

  expect(extracted?.images).toEqual([]);
  expect(extracted?.text).toContain("over the 8.0 MiB this bridge hands the model");
});

it.each(["URL", "unreadable local"] as const)(
  "preserves %s image attachments as text notes when no host answers",
  async (kind) => {
    const workspaceDir = mkdtempSync(join(tmpdir(), "bb-pi-image-fallback-"));
    try {
      const location =
        kind === "URL"
          ? "https://example.com/screenshot.png"
          : join(workspaceDir, "missing.png");
      const input: PromptInput =
        kind === "URL"
          ? { type: "image", url: location }
          : { type: "localImage", path: location };
      const note = `[Attached image: ${location}]`;

      expect(await extractPiPromptInput([input])).toEqual({
        text: note,
        images: [],
      });
      expect(
        await extractPiPromptInput([
          { type: "text", text: "Before", mentions: [] },
          input,
          { type: "text", text: "After", mentions: [] },
        ]),
      ).toEqual({ text: `Before\n${note}\nAfter`, images: [] });
    } finally {
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  },
);

it("invokes a selected skill through Pi's native command", async () => {
  expect(
    await extractText([
      {
        type: "text",
        text: "/inspect src",
        mentions: [selectedSkillMention("inspect", 0)],
      },
    ]),
  ).toBe("/skill:inspect src");
});

it("invokes a selected skill without arguments", async () => {
  expect(
    await extractText([
      {
        type: "text",
        text: "/inspect",
        mentions: [selectedSkillMention("inspect", 0)],
      },
    ]),
  ).toBe("/skill:inspect");
});

it("invokes an explicit skill through Pi's native command", async () => {
  expect(
    await extractText([
      {
        type: "text" as const,
        text: "$inspect src",
        mentions: [selectedSkillMention("inspect", 0, "skill", "$")],
      },
    ]),
  ).toBe("/skill:inspect src");
});

it("moves a selected skill to Pi's command position and preserves its arguments", async () => {
  expect(
    await extractText([
      {
        type: "text",
        text: "Please /inspect src",
        mentions: [selectedSkillMention("inspect", "Please ".length)],
      },
    ]),
  ).toBe("/skill:inspect Please  src");
});

it("preserves argument boundary whitespace", async () => {
  expect(
    await extractText([
      {
        type: "text",
        text: "  before /inspect after  ",
        mentions: [selectedSkillMention("inspect", "  before ".length)],
      },
    ]),
  ).toBe("/skill:inspect  before  after  ");
});

it("preserves text chunks, local files, and local images", async () => {
  const workspaceDir = mkdtempSync(join(tmpdir(), "bb-pi-turn-input-"));
  try {
    const imagePath = join(workspaceDir, "screenshot.png");
    const filePath = join(workspaceDir, "context.txt");
    writeFileSync(imagePath, Buffer.from("fake png data"));
    const extracted = await extractPiPromptInput([
      { type: "text", text: "Before", mentions: [] },
      { type: "localFile", path: filePath },
      {
        type: "text",
        text: "/inspect after",
        mentions: [selectedSkillMention("inspect", 0)],
      },
      { type: "localImage", path: imagePath },
    ]);

    expect(extracted).toEqual({
      text: `/skill:inspect Before\n[Attached file: ${filePath}]\n after`,
      images: [
        {
          data: Buffer.from("fake png data").toString("base64"),
          mimeType: "image/png",
          type: "image",
        },
      ],
    });
  } finally {
    rmSync(workspaceDir, { recursive: true, force: true });
  }
});

it("distinguishes an image-only prompt from empty input", async () => {
  const workspaceDir = mkdtempSync(join(tmpdir(), "bb-pi-image-input-"));
  try {
    const imagePath = join(workspaceDir, "screenshot.png");
    writeFileSync(imagePath, Buffer.from("fake png data"));

    expect(
      await extractPiPromptInput([{ type: "localImage", path: imagePath }]),
    ).toEqual({
      text: "",
      images: [
        {
          data: Buffer.from("fake png data").toString("base64"),
          mimeType: "image/png",
          type: "image",
        },
      ],
    });
    expect(await extractPiPromptInput([])).toBeNull();
    expect(
      await extractPiPromptInput([{ type: "text", text: "", mentions: [] }]),
    ).toBeNull();
  } finally {
    rmSync(workspaceDir, { recursive: true, force: true });
  }
});

it("keeps multiple selected skills unchanged", async () => {
  expect(
    await extractText([
      {
        type: "text",
        text: "/inspect then /review",
        mentions: [
          selectedSkillMention("inspect", 0),
          selectedSkillMention("review", "/inspect then ".length),
        ],
      },
    ]),
  ).toBe("/inspect then /review");
});

it.each([
  {
    name: "empty",
    mention: { ...selectedSkillMention("inspect", 0), end: 0 },
  },
  {
    name: "out-of-bounds",
    mention: { ...selectedSkillMention("inspect", 0), end: 999 },
  },
  {
    name: "text mismatch",
    mention: selectedSkillMention("other", 0),
  },
])("keeps an invalid skill mention unchanged", async ({ mention }) => {
  expect(
    await extractText([
      { type: "text", text: "/inspect src", mentions: [mention] },
    ]),
  ).toBe("/inspect src");
});

it("keeps selected provider commands and unselected slash text unchanged", async () => {
  expect(
    await extractText([
      {
        type: "text",
        text: "/inspect src",
        mentions: [selectedSkillMention("inspect", 0, "command")],
      },
    ]),
  ).toBe("/inspect src");
  expect(
    await extractText([{ type: "text", text: "/inspect src", mentions: [] }]),
  ).toBe("/inspect src");
});

it("rejects invalid skill mentions at the protocol boundary", () => {
  const validMention = selectedSkillMention("inspect", 0);
  const invalidInputs = [
    {
      type: "text",
      text: "/inspect",
      mentions: [{ ...validMention, start: -1 }],
    },
  ];

  for (const input of invalidInputs) {
    expect(
      turnStartParamsSchema.safeParse({
        threadId: "thr_skill_command",
        providerThreadId: "thr_skill_command",
        clientRequestId: "creq_ab23456789",
        input: [input],
        options: {
          permissionMode: "full",
          permissionScope: "full",
          approvalReviewer: null,
          permissionEscalation: null,
        },
      }).success,
    ).toBe(false);
  }
});
