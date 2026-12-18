import { Buffer } from "buffer";
import { Psbt as BackendPsbt } from "bitcoinjs-lib";
import { ecdsaVerify } from "secp256k1";
import { expect, it, vi } from "vitest";
import {
  baseDerivationPath,
  mnemonics,
  multisigCases,
  multisigFixture,
  multisigSwapFixture,
} from "../../__fixtures__/bitcoin-multisig";
import { createMobileWallet } from "../wallet";

vi.mock("react-native-quick-crypto", () => import("node:crypto"));
vi.mock("react-native-quick-base64", () => ({
  fromByteArray: (bytes: Uint8Array) => Buffer.from(bytes).toString("base64"),
}));

it("rejects a proposal that sends a different amount than the approved payment", async () => {
  const { wallet } = await createMobileWallet({ chain: "bitcoin", mnemonic: mnemonics[0]! });
  const { psbt, multisig } = multisigFixture(["0/15", "1/3"], "1/4");
  const approved = {
    ...multisig,
    recipient: { ...multisig.recipient, amountSats: 79_999n },
  };
  const options = {
    psbtHex: psbt.toHex(),
    inputDerivationPaths: ["0/15", "1/3"],
    baseDerivationPath,
    multisig: approved,
  };

  await expect(wallet.signPsbt(options)).rejects.toThrow(/recipient/);
});

it.each(multisigCases)(
  "assembles valid mobile quorum signatures for $name",
  async ({ paths, changePath }) => {
    const { psbt, multisig } = multisigFixture(paths, changePath);
    const signatures = await Promise.all(
      [0, 1].map(async (index) => {
        const { wallet } = await createMobileWallet({
          chain: "bitcoin",
          mnemonic: mnemonics[index]!,
        });
        return wallet.signPsbt({
          psbtHex: psbt.toHex(),
          inputDerivationPaths: index === 0 ? paths : paths.join(","),
          baseDerivationPath,
          multisig,
        });
      }),
    );
    const signed = BackendPsbt.fromHex(signatures[0]!).combine(BackendPsbt.fromHex(signatures[1]!));
    expect(
      signed.validateSignaturesOfAllInputs((key, hash, sig) => ecdsaVerify(sig, hash, key)),
    ).toBe(true);
    signed.finalizeAllInputs();

    const transaction = signed.extractTransaction();
    expect(transaction.outs.map(({ value, script }) => [value, script.toString("hex")])).toEqual(
      psbt.txOutputs.map(({ value, script }) => [
        Number(value),
        Buffer.from(script).toString("hex"),
      ]),
    );
    expect(signed.getFee()).toBe(1000);
  },
);

it.each([
  "input path order",
  "extra input path",
  "outpoint",
  "input amount",
  "input script",
  "signer policy",
  "recipient address",
  "change path",
  "fee",
  "missing change approval",
  "sighash",
])("rejects tampered %s in the approved mobile flow", async (variant) => {
  const { wallet } = await createMobileWallet({ chain: "bitcoin", mnemonic: mnemonics[0]! });
  const { psbt, multisig } = multisigFixture(["0/15", "1/3"], "1/4");
  let paths = ["0/15", "1/3"];
  const firstInput = psbt.data.inputs[0]!;
  switch (variant) {
    case "input path order":
      paths = paths.toReversed();
      break;
    case "extra input path":
      paths.push("0/0");
      break;
    case "outpoint":
      multisig.previousTransactions.reverse();
      break;
    case "input amount":
      firstInput.witnessUtxo!.value -= 1n;
      break;
    case "input script":
      firstInput.witnessScript = psbt.data.inputs[1]!.witnessScript;
      break;
    case "signer policy":
      multisig.threshold = 1;
      break;
    case "recipient address":
      multisig.recipient.address = multisigFixture(["0/0"], "0/0").psbt.txOutputs[1]!.address!;
      break;
    case "change path":
      multisig.changePath = "0/4";
      break;
    case "fee":
      multisig.feeSats += 1n;
      break;
    case "missing change approval":
      multisig.changePath = undefined;
      break;
    case "sighash":
      firstInput.sighashType = 2;
      break;
  }
  await expect(
    wallet.signPsbt({
      psbtHex: psbt.toHex(),
      inputDerivationPaths: paths,
      multisig,
    }),
  ).rejects.toThrow(/Bitcoin multisig/);
});

it.each([
  { name: "with a non-first deposit and change", options: {} },
  { name: "without a memo", options: { includeMemo: false } },
  { name: "without change", options: { includeChange: false } },
])("signs an approved Bitcoin source swap $name and preserves its outputs", async ({ options }) => {
  const { wallet } = await createMobileWallet({ chain: "bitcoin", mnemonic: mnemonics[0]! });
  const { psbt, multisig } = multisigSwapFixture(options);
  const signedHex = await wallet.signPsbt({
    psbtHex: psbt.toHex(),
    inputDerivationPaths: "1/3,0/15",
    multisig,
  });

  const original = BackendPsbt.fromHex(psbt.toHex());
  const signed = BackendPsbt.fromHex(signedHex);
  expect(signed.txOutputs).toEqual(original.txOutputs);
  expect(signed.data.outputs).toEqual(original.data.outputs);
  expect(
    signed.validateSignaturesOfAllInputs((key, hash, sig) => ecdsaVerify(sig, hash, key)),
  ).toBe(true);
});

it.each([
  { name: "an unexpected memo", options: {}, swap: {} },
  { name: "a mismatched memo", options: {}, swap: { memo: "=|lifideadbeef" } },
  { name: "a missing memo", options: { includeMemo: false }, swap: { memo: "=|lifi0123abc" } },
  {
    name: "a non-tracking memo",
    options: { memo: "recipient=example" },
    swap: { memo: "recipient=example" },
  },
  { name: "a value-bearing memo", options: { memoValue: 1n }, swap: { memo: "=|lifi0123abc" } },
  { name: "duplicate memos", options: { duplicateMemo: true }, swap: { memo: "=|lifi0123abc" } },
  {
    name: "duplicate deposits",
    options: { duplicateRecipient: true },
    swap: { memo: "=|lifi0123abc" },
  },
  { name: "swap layout in an ordinary payment", options: {}, swap: undefined },
])("rejects $name", async ({ options, swap }) => {
  const { wallet } = await createMobileWallet({ chain: "bitcoin", mnemonic: mnemonics[0]! });
  const { psbt, multisig } = multisigSwapFixture(options);
  await expect(
    wallet.signPsbt({
      psbtHex: psbt.toHex(),
      inputDerivationPaths: "1/3,0/15",
      multisig: { ...multisig, swap },
    }),
  ).rejects.toThrow(/Bitcoin multisig/);
});
