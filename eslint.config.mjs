import { createPackageConfig } from "./scripts/eslint/create-config.mjs";

export default createPackageConfig({
  react: true,
  ignores: [
    ".worktrees/**",
    "**/.worktrees/**",
    "packages/electron-trpc/**",
    "packages/connector-sdk/**",
    "packages/connectors/**",
  ],
  tsconfigRootDir: import.meta.dirname,
});
