import { experimental_selectedSkillMentions as selectedSkillMentions } from "@get-bb/plugin-sdk/provider-bridge";
import { readFileSync } from "node:fs";
import {
  mimeTypeFromExtension,
  type PromptInput,
} from "@get-bb/plugin-sdk/provider-bridge";
import type { ImageContent } from "@earendil-works/pi-ai";

interface ExtractedPiPromptInput {
  text: string;
  images: ImageContent[];
}

interface SelectedPiSkill {
  chunkIndex: number;
  end: number;
  name: string;
  start: number;
}

/**
 * The bytes of a picture a prompt names.
 *
 * bb hands a bridge a prompt PART, not a file: a `localImage` carries the
 * stored NAME of a project attachment (`shot-1797461769670-fsla10.png`, a file
 * under the server's own `attachments/<project>/`), and an `image` carries a
 * URL. Neither is something `readFileSync` can open from the bridge's cwd,
 * which is why both became a text note and the person watched their screenshot
 * arrive while the model was told a file name.
 *
 * The host that owns the thread is the one that can answer, so it answers here.
 * An implementation MUST NOT throw and MUST NOT return a picture it could not
 * read: `{ reason }` is the sentence the model is shown instead.
 */
export interface PiPromptImageReader {
  read(
    part:
      | { type: "localImage"; path: string; name?: string }
      | { type: "image"; url: string },
  ): Promise<{ bytes: Uint8Array; mimeType: string } | { reason: string }>;
}

/**
 * The largest picture this bridge inlines. A model is handed base64, a third
 * larger than the file, on every turn that carries it; bb's own upload cap is
 * far above this, so a picture over it is NAMED rather than silently dropped.
 */
export const MAX_INLINE_IMAGE_BYTES = 8 * 1024 * 1024;

const megabytes = (bytes: number) => (bytes / (1024 * 1024)).toFixed(1);

function inlineImage(
  bytes: Uint8Array,
  mimeType: string,
): ImageContent | null {
  if (bytes.byteLength > MAX_INLINE_IMAGE_BYTES) return null;
  return {
    type: "image",
    data: Buffer.from(bytes).toString("base64"),
    mimeType,
  };
}

export async function extractPiPromptInput(
  input: PromptInput[],
  reader?: PiPromptImageReader,
): Promise<ExtractedPiPromptInput | null> {
  const chunks: string[] = [];
  const images: ImageContent[] = [];
  const skills: SelectedPiSkill[] = [];
  for (const item of input) {
    if (item.type === "text") {
      const chunkIndex = chunks.push(item.text) - 1;
      for (const mention of selectedSkillMentions(item)) {
        skills.push({
          chunkIndex,
          end: mention.end,
          name: mention.resource.name,
          start: mention.start,
        });
      }
    } else if (item.type === "localImage") {
      const named = item.name ?? item.path;
      const answered = reader
        ? await reader.read({
            type: "localImage",
            path: item.path,
            name: item.name,
          })
        : undefined;
      if (answered && "bytes" in answered) {
        const inline = inlineImage(answered.bytes, answered.mimeType);
        if (inline) {
          images.push(inline);
          continue;
        }
        chunks.push(
          `[Attached image "${named}" did not come through: it is ${megabytes(answered.bytes.byteLength)} MiB, over the ${megabytes(MAX_INLINE_IMAGE_BYTES)} MiB this bridge hands the model. Ask them to send a smaller one.]`,
        );
        continue;
      }
      if (answered && "reason" in answered) {
        chunks.push(
          `[Attached image "${named}" did not come through: ${answered.reason} Tell them it did not arrive and ask them to send it again.]`,
        );
        continue;
      }
      try {
        const data = readFileSync(item.path).toString("base64");
        images.push({
          type: "image",
          data,
          mimeType: mimeTypeFromExtension(item.path),
        });
      } catch {
        chunks.push(`[Attached image: ${item.path}]`);
      }
    } else if (item.type === "image") {
      const answered = reader
        ? await reader.read({ type: "image", url: item.url })
        : undefined;
      if (answered && "bytes" in answered) {
        const inline = inlineImage(answered.bytes, answered.mimeType);
        if (inline) {
          images.push(inline);
          continue;
        }
        chunks.push(
          `[Attached image at ${item.url} did not come through: it is ${megabytes(answered.bytes.byteLength)} MiB, over the ${megabytes(MAX_INLINE_IMAGE_BYTES)} MiB this bridge hands the model.]`,
        );
        continue;
      }
      if (answered && "reason" in answered) {
        chunks.push(
          `[Attached image at ${item.url} did not come through: ${answered.reason}]`,
        );
        continue;
      }
      chunks.push(`[Attached image: ${item.url}]`);
    } else if (item.type === "localFile") {
      chunks.push(
        item.name
          ? `[Attached file "${item.name}": ${item.path}]`
          : `[Attached file: ${item.path}]`,
      );
    }
  }
  const [skill] = skills;
  if (skills.length === 1 && skill) {
    const chunk = chunks[skill.chunkIndex];
    if (chunk !== undefined) {
      chunks[skill.chunkIndex] =
        `${chunk.slice(0, skill.start)}${chunk.slice(skill.end)}`;
      const argumentsText = chunks.join("\n");
      const separator = argumentsText.startsWith(" ") ? "" : " ";
      return {
        text: `/skill:${skill.name}${argumentsText ? `${separator}${argumentsText}` : ""}`,
        images,
      };
    }
  }
  const text = chunks.length > 0 ? chunks.join("\n") : null;
  if (!text && images.length === 0) return null;
  return { text: text ?? "", images };
}
