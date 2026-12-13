import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "tests",
  timeout: 60000,
  retries: 0,
  reporter: [["list"]],
  use: {
    // Playwright's own Chromium — never the user's browser
    browserName: "chromium",
    headless: true,
  },
});
