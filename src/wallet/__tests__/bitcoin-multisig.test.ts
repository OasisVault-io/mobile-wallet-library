import { Buffer } from "buffer";
import { Psbt as BackendPsbt } from "bitcoinjs-lib";
import * as bitcoin from "bitcoinjs-lib-v7";
import { ecdsaVerify } from "secp256k1";
import { expect, it, vi } from "vitest";
import {
  baseDerivationPath,
  layerSwapFixture,
  layerSwapMemo,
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

it("signs an approved LayerSwap Taproot swap with a 21-byte binary memo, change and provider fee outputs", async () => {
  const { wallet } = await createMobileWallet({ chain: "bitcoin", mnemonic: mnemonics[0]! });
  const { psbt, multisig } = layerSwapFixture();
  expect(psbt.txOutputs).toHaveLength(5);
  expect(Buffer.from(layerSwapMemo.slice(4), "hex")).toHaveLength(21);
  expect(multisig.swap.memo).toBe(layerSwapMemo);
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

it("signs a LayerSwap Taproot swap with a UTF-8 tracking memo and provider fee outputs", async () => {
  const { wallet } = await createMobileWallet({ chain: "bitcoin", mnemonic: mnemonics[0]! });
  const memo = "=|lifi0123abc";
  const { psbt, multisig } = layerSwapFixture({ memo });
  const signedHex = await wallet.signPsbt({
    psbtHex: psbt.toHex(),
    inputDerivationPaths: "1/3,0/15",
    multisig,
  });
  expect(BackendPsbt.fromHex(signedHex).txOutputs).toEqual(
    BackendPsbt.fromHex(psbt.toHex()).txOutputs,
  );
});

it.each([
  { name: "an invalid hex memo", options: { memo: `hex:${"00".repeat(21)}` } },
  {
    name: "a tampered provider fee total",
    options: { fromAmount: 190_001n, depositValue: 180_000n },
  },
  {
    name: "more than two provider fee outputs",
    options: { feeOutputs: [6_000n, 2_000n, 2_000n] },
  },
  {
    name: "a missing change output",
    options: { includeChange: false, fromAmount: 199_000n },
  },
  { name: "a duplicate deposit", options: { duplicateDeposit: true } },
])("rejects a LayerSwap Taproot swap with $name", async ({ options }) => {
  const { wallet } = await createMobileWallet({ chain: "bitcoin", mnemonic: mnemonics[0]! });
  const { psbt, multisig } = layerSwapFixture(options);
  await expect(
    wallet.signPsbt({
      psbtHex: psbt.toHex(),
      inputDerivationPaths: "1/3,0/15",
      multisig,
    }),
  ).rejects.toThrow(/Bitcoin multisig/);
});

it("signs a small LayerSwap Taproot swap whose dust-clamped provider fees exceed the approved amount", async () => {
  const { wallet } = await createMobileWallet({ chain: "bitcoin", mnemonic: mnemonics[0]! });
  const p2sh = bitcoin.payments.p2sh({ hash: new Uint8Array(20).fill(0x60) }).output!;
  const { psbt, multisig } = layerSwapFixture({
    fromAmount: 10_000n,
    depositValue: 9_875n,
    feeOutputs: [294n, { value: 540n, script: p2sh }],
  });
  const signedHex = await wallet.signPsbt({
    psbtHex: psbt.toHex(),
    inputDerivationPaths: "1/3,0/15",
    multisig,
  });
  expect(BackendPsbt.fromHex(signedHex).txOutputs).toEqual(
    BackendPsbt.fromHex(psbt.toHex()).txOutputs,
  );
});

it("rejects a small LayerSwap Taproot swap with a tampered dust provider fee", async () => {
  const { wallet } = await createMobileWallet({ chain: "bitcoin", mnemonic: mnemonics[0]! });
  const p2sh = bitcoin.payments.p2sh({ hash: new Uint8Array(20).fill(0x60) }).output!;
  const { psbt, multisig } = layerSwapFixture({
    fromAmount: 10_000n,
    depositValue: 9_875n,
    feeOutputs: [300n, { value: 540n, script: p2sh }],
  });
  await expect(
    wallet.signPsbt({
      psbtHex: psbt.toHex(),
      inputDerivationPaths: "1/3,0/15",
      multisig,
    }),
  ).rejects.toThrow(/Bitcoin multisig/);
});

it("signs a small LayerSwap swap with a matching approved deposit amount", async () => {
  const { wallet } = await createMobileWallet({ chain: "bitcoin", mnemonic: mnemonics[0]! });
  const p2sh = bitcoin.payments.p2sh({ hash: new Uint8Array(20).fill(0x60) }).output!;
  const { psbt, multisig } = layerSwapFixture({
    fromAmount: 10_000n,
    depositValue: 9_875n,
    depositAmountSats: 9_875n,
    feeOutputs: [294n, { value: 540n, script: p2sh }],
  });
  const signedHex = await wallet.signPsbt({
    psbtHex: psbt.toHex(),
    inputDerivationPaths: "1/3,0/15",
    multisig,
  });
  expect(BackendPsbt.fromHex(signedHex).txOutputs).toEqual(
    BackendPsbt.fromHex(psbt.toHex()).txOutputs,
  );
});

it.each([
  {
    name: "a deposit drain of 1 satoshi with the remainder as a provider fee",
    options: { depositValue: 1n, feeOutputs: [9_999n] },
  },
  {
    name: "a deposit equal to the approved amount plus a P2PKH dust output",
    options: {
      depositValue: 10_000n,
      depositAmountSats: 10_000n,
      feeOutputs: [
        {
          value: 546n,
          script: bitcoin.payments.p2pkh({ hash: new Uint8Array(20).fill(0x70) }).output!,
        },
      ],
    },
  },
  {
    name: "a mismatched approved deposit amount",
    options: {
      depositValue: 9_875n,
      depositAmountSats: 9_000n,
      feeOutputs: [
        294n,
        {
          value: 540n,
          script: bitcoin.payments.p2sh({ hash: new Uint8Array(20).fill(0x60) }).output!,
        },
      ],
    },
  },
  {
    name: "a malformed P2SH provider fee script",
    options: {
      depositValue: 9_875n,
      feeOutputs: [
        294n,
        {
          value: 540n,
          script: Uint8Array.from([0xa9, 0x14, ...new Uint8Array(19).fill(1), 0x88]),
        },
      ],
    },
  },
  {
    name: "a malformed P2PKH provider fee script",
    options: {
      depositValue: 9_875n,
      feeOutputs: [
        294n,
        {
          value: 546n,
          script: Uint8Array.from([0x76, 0xa9, 0x14, ...new Uint8Array(20).fill(1), 0x88, 0xad]),
        },
      ],
    },
  },
])("rejects a LayerSwap swap with $name", async ({ options }) => {
  const { wallet } = await createMobileWallet({ chain: "bitcoin", mnemonic: mnemonics[0]! });
  const { psbt, multisig } = layerSwapFixture({
    fromAmount: 10_000n,
    ...options,
  });
  await expect(
    wallet.signPsbt({
      psbtHex: psbt.toHex(),
      inputDerivationPaths: "1/3,0/15",
      multisig,
    }),
  ).rejects.toThrow(/Bitcoin multisig/);
});

it.each([
  ["a testnet Taproot address", "tb1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqp3mvzv"],
  [
    "an invalid Taproot x-only key",
    "bc1pqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqpqqenm",
  ],
])("rejects a recipient with %s", async (_, address) => {
  const { wallet } = await createMobileWallet({ chain: "bitcoin", mnemonic: mnemonics[0]! });
  const { psbt, multisig } = layerSwapFixture();
  await expect(
    wallet.signPsbt({
      psbtHex: psbt.toHex(),
      inputDerivationPaths: "1/3,0/15",
      multisig: { ...multisig, recipient: { ...multisig.recipient, address } },
    }),
  ).rejects.toThrow();
});
