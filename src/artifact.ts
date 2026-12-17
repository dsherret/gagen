import { parseActionUses } from "./pin.ts";
import { Step } from "./step.ts";

/** Options for {@linkcode Artifact.upload}. */
export interface UploadConfig {
  /** Path or glob of the files to upload. */
  path: string;
  /** Overrides the retention configured on the artifact. */
  retentionDays?: number;
}

/** Options for {@linkcode Artifact.download}. */
export interface DownloadConfig {
  /** Directory to extract the artifact into. */
  dirPath?: string;
}

/**
 * Versions or full action references for `actions/upload-artifact` and
 * `actions/download-artifact`.
 */
export interface ArtifactVersions {
  /**
   * Version (ex. `v7`) or full action reference (ex.
   * `actions/upload-artifact@v7`) for uploads. Defaults to `v7`.
   */
  upload?: string;
  /**
   * Version (ex. `v8`) or full action reference (ex.
   * `actions/download-artifact@v8`) for downloads. Defaults to `v8`.
   */
  download?: string;
}

/** Options for {@linkcode artifact}. */
export interface ArtifactOptions {
  /**
   * Version of the upload/download actions to use, or an object specifying
   * separate versions or full action references (ex.
   * `actions/upload-artifact@v7`) for each. Defaults to `v7` for uploads and
   * `v8` for downloads.
   */
  version?: string | ArtifactVersions;
  /** Default retention for uploads of this artifact. */
  retentionDays?: number;
}

/**
 * A named build artifact, providing the upload and download steps that move it
 * between jobs. A download automatically infers a job `needs` on every job that
 * uploads the artifact, regardless of the order the steps were created in.
 */
export class Artifact {
  /** The artifact name shared by its upload and download steps. */
  readonly name: string;
  readonly #uses: { readonly upload: string; readonly download: string };
  readonly #retentionDays?: number;
  // shared by reference with every download step, so uploads created after a
  // download still contribute to that download's inferred `needs`
  readonly #uploadSteps: Step<string>[] = [];

  constructor(name: string, options?: ArtifactOptions) {
    this.name = name;
    const version = options?.version;
    if (typeof version === "string") {
      if (isFullActionRef(version)) {
        throw new Error(
          "Pass full action references via `version: { upload, download }` instead of a single string.",
        );
      }
      this.#uses = {
        upload: `actions/upload-artifact@${version}`,
        download: `actions/download-artifact@${version}`,
      };
    } else {
      this.#uses = {
        upload: resolveArtifactUses(
          "actions/upload-artifact",
          DEFAULT_UPLOAD_VERSION,
          version?.upload,
        ),
        download: resolveArtifactUses(
          "actions/download-artifact",
          DEFAULT_DOWNLOAD_VERSION,
          version?.download,
        ),
      };
    }
    this.#retentionDays = options?.retentionDays;
  }

  /** Creates a step that uploads the artifact. */
  upload(config: UploadConfig): Step {
    const withObj: Record<string, string | number | boolean> = {
      name: this.name,
      path: config.path,
    };
    const retentionDays = config.retentionDays ?? this.#retentionDays;
    if (retentionDays != null) {
      withObj["retention-days"] = retentionDays;
    }
    const uploadStep = new Step({
      name: `Upload artifact ${this.name}`,
      uses: this.#uses.upload,
      with: withObj,
    });
    this.#uploadSteps.push(uploadStep);
    return uploadStep;
  }

  /** Creates a step that downloads the artifact. */
  download(config: DownloadConfig = {}): Step {
    const withObj: Record<string, string | number | boolean> = {
      name: this.name,
    };
    if (config.dirPath != null) {
      withObj.path = config.dirPath;
    }
    return new Step(
      {
        name: `Download artifact ${this.name}`,
        uses: this.#uses.download,
        with: withObj,
      },
      this.#uploadSteps,
    );
  }
}

/** Defines a named artifact to move files between jobs. */
export function artifact(
  name: string,
  options?: ArtifactOptions,
): Artifact {
  return new Artifact(name, options);
}

const DEFAULT_UPLOAD_VERSION = "v7";
const DEFAULT_DOWNLOAD_VERSION = "v8";

function resolveArtifactUses(
  defaultRepo: string,
  defaultVersion: string,
  version: string | undefined,
): string {
  if (version == null) {
    return `${defaultRepo}@${defaultVersion}`;
  }
  return isFullActionRef(version) ? version : `${defaultRepo}@${version}`;
}

function isFullActionRef(value: string): boolean {
  if (
    value.startsWith("./") ||
    value.startsWith("../") ||
    value.startsWith("$/") ||
    value.startsWith("docker://")
  ) {
    return true;
  }
  return parseActionUses(value) != null;
}
