import assert from "node:assert/strict";
import test from "node:test";
import { detectCardSide, extractIdNumber, extractName } from "../src/id-ocr.ts";

test("extracts a labeled ID number while correcting common OCR substitutions", () => {
  assert.equal(extractIdNumber("ID NO: 25O2 5885"), "25025885");
});

test("does not turn ID label text into a false ID number", () => {
  assert.equal(extractIdNumber("ID NUMBER\nAMINA WANJIKU"), "");
});

test("extracts names from labeled fields and rejects OCR noise", () => {
  assert.equal(extractName("SURNAME: WANJIKU\nOTHER NAMES: AMINA"), "Wanjiku Amina");
  assert.equal(extractName("LE A SD £ LO"), "");
});

test("suggests the card side only when enough side-specific text is present", () => {
  assert.equal(detectCardSide("REPUBLIC OF KENYA\nNATIONAL IDENTITY CARD\nID NO 12345678"), "FRONT");
  assert.equal(detectCardSide("THUMBPRINT\nPLACE OF ISSUE NAIROBI"), "BACK");
  assert.equal(detectCardSide("SIGNATURE"), undefined);
});
