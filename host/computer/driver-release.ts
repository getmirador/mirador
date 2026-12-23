import { MAC_DRIVER_APP } from "../../shared/computer-setup.ts";
import { RELEASES_REPOSITORY } from "../../shared/newer-version.ts";

/** The release of cua-driver (MIT, github.com/trycua/cua) Mirador is pinned to. */
export const DRIVER_VERSION = "0.84.1";

export const CUA_RELEASE_URL = `https://github.com/trycua/cua/releases/download/cua-driver-rs-v${DRIVER_VERSION}/`;

/**
 * macOS asks for permissions in the name of the app that uses them, so there cua's app goes by Mirador's name.
 * scripts/publish-computer-driver.ts makes it, publishes it and writes its release here.
 */
export const MAC_BUNDLE_ID = "com.sodre90.mirador.computer";
export const MAC_ARCHIVE = `mirador-computer-control-${DRIVER_VERSION}-darwin-arm64.tar.gz`;
export const MAC_EXECUTABLE = `${MAC_DRIVER_APP}.app/Contents/MacOS/cua-driver`;
const MAC_RELEASE = { tag: "computer-control-0.84.1-ea08810", size: 13_243_251, sha256: "ea08810d1f688b4ae298893726b2787f26f6b6cb32c5876d3f0fb9f03712e426" };

export const macPackage = ({ tag, size, sha256 }: typeof MAC_RELEASE): DriverPackage => ({
  version: DRIVER_VERSION,
  file: MAC_ARCHIVE,
  url: `https://github.com/${RELEASES_REPOSITORY}/releases/download/${tag}/${MAC_ARCHIVE}`,
  size,
  sha256,
  topFolders: 0,
  executable: MAC_EXECUTABLE,
});

/** One system's archive of a release, and where its program is once unpacked. */
export interface DriverPackage {
  version: string;
  file: string;
  url: string;
  size: number;
  sha256: string;
  /** How many folders the archive puts above its files. */
  topFolders: 0 | 1;
  executable: string;
}

const pinned = (target: string, size: number, sha256: string, topFolders: 0 | 1, executable: string): DriverPackage => {
  const file = `cua-driver-rs-${DRIVER_VERSION}-${target}`;
  return { version: DRIVER_VERSION, file, url: `${CUA_RELEASE_URL}${file}`, size, sha256, topFolders, executable };
};

const PACKAGES = new Map<string, DriverPackage>([
  ["darwin-arm64", macPackage(MAC_RELEASE)],
  ["linux-arm64", pinned("linux-arm64-cli.tar.gz", 16_685_578, "b7ced7288514e351677306f69f4d261762056e3980b40a90fc1e1d716a8b184d", 0, "cua-driver")],
  ["linux-x64", pinned("linux-x86_64-cli.tar.gz", 17_736_541, "bbf2727b15ca95eb37f37786846131b0d09938eb154af7414913735228f8c3da", 0, "cua-driver")],
  ["win32-x64", pinned("windows-x86_64-cli.zip", 23_081_584, "31780f43beae61b25a8f20d0af99fb7e19c0fcfd016c5ff9d08211d3a161f4a7", 1, "cua-driver.exe")],
]);

export const driverPackage = (platform: NodeJS.Platform, arch: string) => PACKAGES.get(`${platform}-${arch}`) ?? null;
