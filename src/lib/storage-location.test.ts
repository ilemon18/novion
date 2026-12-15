import { describe, expect, it } from "vitest";
import { storageLocationOf } from "./storage-location";

describe("storageLocationOf", () => {
  it("recognises the local documents root", () => {
    expect(storageLocationOf("/Users/me/Documents/Novion")).toBe("local");
    expect(storageLocationOf("C:\\Users\\me\\Documents\\Novion")).toBe("local");
  });

  it("recognises the iCloud Drive root", () => {
    expect(
      storageLocationOf(
        "/Users/me/Library/Mobile Documents/com~apple~CloudDocs/Novion",
      ),
    ).toBe("icloud");
  });

  it("does not treat a folder merely named iCloud as the iCloud root", () => {
    expect(storageLocationOf("/Users/me/Documents/iCloud/Novion")).toBe("local");
  });
});
