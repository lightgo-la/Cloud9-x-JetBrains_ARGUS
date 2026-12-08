// ARGUS as one program (build-exe.mjs): a double click starts the server and opens the browser.
import { start } from "./server.mjs";

start({ program: true }).then(
  (stays) => {
    if (!stays) return setTimeout(() => process.exit(0), 1500); // the browser is being started
    console.log("\nLeave this window open while you use ARGUS. Close it to stop.\nARGUS를 쓰는 동안 이 창을 열어 두세요. 닫으면 종료됩니다.");
  },
  (e) => {
    console.error(`${e.message}\n\nPress Enter to close this window.`);
    // The window would be gone before anybody has read this.
    if (!process.stdin.isTTY) process.exit(1);
    process.stdin.once("data", () => process.exit(1));
  },
);
