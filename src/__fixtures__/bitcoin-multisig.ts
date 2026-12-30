import { Buffer } from "buffer";
import { HDKey } from "@scure/bip32";
import { entropyToMnemonic, mnemonicToSeedSync } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import * as bitcoin from "bitcoinjs-lib-v7";

export const baseDerivationPath = "m/49'/0'/0'";
export const mnemonics = [1, 2, 3].map((byte) =>
  entropyToMnemonic(new Uint8Array(16).fill(byte), wordlist),
);
const roots = mnemonics.map((mnemonic) => HDKey.fromMasterSeed(mnemonicToSeedSync(mnemonic)));
const signers = roots.map((root) => ({
  baseDerivationPath,
  masterFingerprint: root.fingerprint.toString(16).padStart(8, "0"),
  extendedPublicKey: root.derive(baseDerivationPath).publicExtendedKey,
}));

export function fixtureKey(signer: number, path: string) {
  return roots[signer]!.derive(`${baseDerivationPath}/${path}`);
}

function payment(path: string) {
  const pubkeys = roots
    .map((_, signer) => fixtureKey(signer, path).publicKey!)
    .toSorted(Buffer.compare);
  const multisig = bitcoin.payments.p2ms({ m: 2, pubkeys });
  return bitcoin.payments.p2sh({ redeem: bitcoin.payments.p2wsh({ redeem: multisig }) });
}

export function multisigFixture(paths: string[], changePath?: string) {
  const psbt = new bitcoin.Psbt();
  const previousTransactions = paths.map((path, i) => {
    const input = payment(path);
    const previous = new bitcoin.Transaction();
    previous.addInput(new Uint8Array(32).fill(i + 1), 0);
    previous.addOutput(input.output!, 100_000n);
    psbt.addInput({
      hash: previous.getId(),
      index: 0,
      witnessUtxo: { script: input.output!, value: 100_000n },
      redeemScript: input.redeem!.output!,
      witnessScript: input.redeem!.redeem!.output!,
    });
    return previous.toHex();
  });
  const recipient = bitcoin.payments.p2wpkh({ hash: new Uint8Array(20).fill(4) });
  const feeSats = 1_000n;
  const total = 100_000n * BigInt(paths.length);
  const amountSats = changePath ? 80_000n : total - feeSats;
  psbt.addOutput({ script: recipient.output!, value: amountSats });
  if (changePath) {
    psbt.addOutput({ script: payment(changePath).output!, value: total - amountSats - feeSats });
  }
  return {
    psbt,
    multisig: {
      threshold: 2,
      signers,
      previousTransactions,
      recipient: { address: recipient.address!, amountSats },
      feeSats,
      changePath,
    },
  };
}

export const multisigCases = [
  { name: "legacy receive", paths: ["0/0"], changePath: "0/0" },
  { name: "later receive", paths: ["0/15"], changePath: "0/16" },
  { name: "spends change without creating change", paths: ["1/3"], changePath: undefined },
  { name: "mixed receive and change", paths: ["1/3", "0/0", "0/15"], changePath: "1/4" },
];

export function signFixtureInput(psbt: bitcoin.Psbt, signer: number, index: number, path: string) {
  const key = fixtureKey(signer, path);
  psbt.signInput(index, { publicKey: key.publicKey!, sign: (hash) => key.sign(hash) });
}

export function multisigSwapFixture({
  changePath = "1/4",
  memo = "=|lifi0123abc",
  includeMemo = true,
  includeChange = true,
  memoValue = 0n,
  duplicateMemo = false,
  duplicateRecipient = false,
} = {}) {
  const { psbt: ordinary, multisig } = multisigFixture(
    ["1/3", "0/15"],
    includeChange ? changePath : undefined,
  );
  const psbt = new bitcoin.Psbt();
  ordinary.txInputs.forEach((input, index) => {
    psbt.addInput({ ...input, ...ordinary.data.inputs[index] });
  });
  const [recipient, change] = ordinary.txOutputs;
  if (change) psbt.addOutput({ script: change.script, value: change.value - memoValue });
  if (includeMemo) {
    const script = bitcoin.script.compile([bitcoin.opcodes.OP_RETURN, Buffer.from(memo)]);
    psbt.addOutput({ script, value: memoValue });
    if (duplicateMemo) psbt.addOutput({ script, value: 0n });
  }
  psbt.addOutput(recipient!);
  if (duplicateRecipient) psbt.addOutput({ ...recipient!, value: 0n });
  psbt.addUnknownKeyValToOutput(0, {
    key: Uint8Array.of(0xfc, 1, 0x78, 0),
    value: Uint8Array.of(7),
  });
  return { psbt, multisig: { ...multisig, swap: includeMemo ? { memo } : {} } };
}

// BIP86 first mainnet Taproot address (m/86'/0'/0'/0/0); its key is a valid x-only point.
export const layerSwapRecipient = "bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr";
const layerSwapScript = bitcoin.script.compile([
  bitcoin.opcodes.OP_1,
  bitcoin.address.fromBech32(layerSwapRecipient).data,
]);
// LayerSwap 21-byte memo: 7 ASCII hex characters, ";=|lifi", then 7 arbitrary bytes.
export const layerSwapMemo =
  "hex:" +
  Buffer.concat([
    Buffer.from("0123456;=|lifi", "latin1"),
    Buffer.from([0x00, 0xff, 0x0a, 0x7f, 0x80, 0x01, 0xfe]),
  ]).toString("hex");

function memoPayload(memo: string | undefined) {
  if (memo === undefined) return undefined;
  return memo.startsWith("hex:") ? Buffer.from(memo.slice(4), "hex") : Buffer.from(memo, "utf8");
}

export type LayerSwapFeeOutput = bigint | { value: bigint; script: Uint8Array };

export function layerSwapFixture({
  changePath = "1/4" as string | null,
  includeChange,
  memo = layerSwapMemo as string | undefined,
  psbtMemo = memo,
  includeMemo = true,
  memoValue = 0n,
  feeOutputs = [5_000n, 4_000n] as readonly LayerSwapFeeOutput[],
  fromAmount,
  depositValue,
  depositAmountSats,
  duplicateDeposit = false,
}: {
  changePath?: string | null;
  includeChange?: boolean;
  memo?: string;
  psbtMemo?: string;
  includeMemo?: boolean;
  memoValue?: bigint;
  feeOutputs?: readonly LayerSwapFeeOutput[];
  fromAmount?: bigint;
  depositValue?: bigint;
  depositAmountSats?: bigint;
  duplicateDeposit?: boolean;
} = {}) {
  const approvedChangePath = changePath ?? undefined;
  const withChange = includeChange ?? approvedChangePath !== undefined;
  const { psbt: ordinary, multisig } = multisigFixture(["1/3", "0/15"], approvedChangePath);
  const total = 200_000n;
  const feeSats = 1_000n;
  const fees = feeOutputs.map((fee, index) =>
    typeof fee === "bigint"
      ? {
          value: fee,
          script: bitcoin.payments.p2wpkh({ hash: new Uint8Array(20).fill(0x50 + index) }).output!,
        }
      : fee,
  );
  const feeTotal = fees.reduce((sum, fee) => sum + fee.value, 0n);
  const amountSats = fromAmount ?? (withChange ? 190_000n : total - feeSats);
  const deposit = depositValue ?? amountSats - feeTotal;
  const changeValue = total - feeSats - deposit - feeTotal;
  const psbt = new bitcoin.Psbt();
  ordinary.txInputs.forEach((input, index) => {
    psbt.addInput({ ...input, ...ordinary.data.inputs[index] });
  });
  const change = ordinary.txOutputs[1];
  if (withChange && change) {
    psbt.addOutput({ script: change.script, value: changeValue });
  }
  psbt.addOutput({ script: layerSwapScript, value: duplicateDeposit ? deposit - 1n : deposit });
  for (const fee of fees) {
    psbt.addOutput({ script: fee.script, value: fee.value });
  }
  if (includeMemo) {
    psbt.addOutput({
      script: bitcoin.script.compile([
        bitcoin.opcodes.OP_RETURN,
        memoPayload(psbtMemo) ?? Buffer.alloc(0),
      ]),
      value: memoValue,
    });
  }
  if (duplicateDeposit) psbt.addOutput({ script: layerSwapScript, value: 1n });
  return {
    psbt,
    multisig: {
      ...multisig,
      recipient: { address: layerSwapRecipient, amountSats },
      feeSats,
      changePath: approvedChangePath,
      swap: {
        ...(memo !== undefined && { memo }),
        ...(depositAmountSats !== undefined && { depositAmountSats }),
      },
    },
  };
}
