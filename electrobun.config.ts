import type { ElectrobunConfig } from "electrobun";
import { resolveAccountBuildDefines } from "./scripts/account-build-config";

const macUsesCef = process.platform === "darwin";
const accountDefines = resolveAccountBuildDefines();

const config: ElectrobunConfig = {
  app: {
    name: "Kip",
    identifier: "ai.kip.desktop",
    version: "0.3.1",
    description: "A quiet desktop assistant built with Electrobun and Pi",
    urlSchemes: ["kip"],
  },
  scripts: {
    // Two passes in one hook: our own rcedit run (Electrobun's icon embedding
    // cannot resolve its bundled rcedit) and the macOS launcher patch for the
    // real app bundle that goes inside the self-extracting tarball.
    postBuild: "scripts/post-build.ts",
    postWrap: "scripts/patch-macos-launcher.ts",
  },
  build: {
    bun: {
      entrypoint: "src/bun/index.ts",
      define: accountDefines,
    },
    copy: {
      "dist/index.html": "views/mainview/index.html",
      "dist/assets": "views/mainview/assets",
      // Plugin pages load at views://plugins/<id>/index.html (`plugins` is the URL
      // authority), so `/assets/...` resolves to views://plugins/assets/.
      "dist-plugins/plugins": "views/plugins",
      "dist-plugins/assets": "views/plugins/assets",
      "dist-cli/kip-cli.js": "cli/kip-cli.js",
    },
    mac: {
      bundleCEF: true,
      defaultRenderer: macUsesCef ? "cef" : "native",
    },
    linux: {
      bundleCEF: false,
      icon: "assets/icon.png",
    },
    win: {
      bundleCEF: false,
      icon: "assets/icon.ico",
    },
  },
};

export default config;
