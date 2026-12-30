import { HDKey } from "@scure/bip32";
import * as bitcoin from "bitcoinjs-lib-v7";
import { Buffer } from "buffer";
import * as secp256k1 from "secp256k1";

/** Public key origin from the original vault policy. */
export type BitcoinMultisigKeyOrigin = {
  baseDerivationPath: string;
  masterFingerprint: string;
  extendedPublicKey: string;
};

/** Independently sourced data for approving a Bitcoin multisig payment. */
export type BitcoinMultisigApproval = {
  /** Threshold and ordered key origins from the original vault policy. */
  threshold: number;
  signers: readonly BitcoinMultisigKeyOrigin[];
  /** Raw previous transactions in PSBT input order. Each transaction ID is checked. */
  previousTransactions: readonly string[];
  /** Recipient and satoshi amount approved on the client. */
  recipient: { address: string; amountSats: bigint };
  feeSats: bigint;
  /** Proposal-pinned 0/index or 1/index, absent for a payment without change. */
  changePath?: string;
  /** Set for a verified Bitcoin source swap. Supply the approved tracking memo when present. */
  swap?: { memo?: string; depositAmountSats?: bigint };
};

export function sameKeyOrigin(a: BitcoinMultisigKeyOrigin, b: BitcoinMultisigKeyOrigin) {
  return (
    a.extendedPublicKey === b.extendedPublicKey &&
    a.baseDerivationPath === b.baseDerivationPath &&
    a.masterFingerprint.toLowerCase() === b.masterFingerprint.toLowerCase()
  );
}

function matchScript(actual: Uint8Array | undefined, expected: Uint8Array) {
  return actual !== undefined && Buffer.compare(actual, expected) === 0;
}

function isVaultPath(path: string) {
  return /^[01]\/(0|[1-9]\d*)$/.test(path) && Number(path.slice(2)) < 0x80000000;
}

function decodeTaprootAddress(address: string) {
  let decoded: bitcoin.address.Bech32Result;
  try {
    decoded = bitcoin.address.fromBech32(address);
  } catch {
    return undefined;
  }
  if (
    decoded.prefix !== bitcoin.networks.bitcoin.bech32 ||
    decoded.version !== 1 ||
    decoded.data.length !== 32 ||
    !secp256k1.publicKeyVerify(Buffer.concat([Buffer.from([0x02]), decoded.data]))
  ) {
    return undefined;
  }
  return decoded.data;
}

function recipientToOutputScript(address: string) {
  try {
    return bitcoin.address.toOutputScript(address);
  } catch (error) {
    // bitcoinjs-lib v7 compiles Bech32m v1 (Taproot) outputs through its ECC library.
    // Hermes has no WASM tiny-secp256k1, so verify the x-only key and compile it directly.
    const pubkey = decodeTaprootAddress(address);
    if (pubkey === undefined) throw error;
    return bitcoin.script.compile([bitcoin.opcodes.OP_1, pubkey]);
  }
}

function dustFloorForScript(script: Uint8Array): bigint | undefined {
  if (script.length === 22 && script[0] === 0x00 && script[1] === 0x14) return 294n;
  if (
    script.length === 34 &&
    ((script[0] === 0x00 && script[1] === 0x20) || (script[0] === 0x51 && script[1] === 0x20))
  ) {
    return 330n;
  }
  if (script.length === 23 && script[0] === 0xa9 && script[1] === 0x14 && script[22] === 0x87) {
    return 540n;
  }
  if (
    script.length === 25 &&
    script[0] === 0x76 &&
    script[1] === 0xa9 &&
    script[2] === 0x14 &&
    script[23] === 0x88 &&
    script[24] === 0xac
  ) {
    return 546n;
  }
  return undefined;
}

const MAX_SWAP_PROVIDER_FEE_BPS = 500n;

function matchesApprovedSwapAmount(
  depositValue: bigint,
  amountSats: bigint,
  providerFeeOutputs: readonly { script: Uint8Array; value: bigint }[],
  depositAmountSats: bigint | undefined,
) {
  if (
    depositAmountSats !== undefined &&
    (depositAmountSats <= 0n ||
      depositAmountSats > amountSats ||
      depositValue !== depositAmountSats)
  ) {
    return false;
  }
  if (providerFeeOutputs.length === 0) return depositValue === amountSats;
  if (depositValue <= 0n || depositValue >= amountSats) return false;
  if ((amountSats - depositValue) * 10_000n > amountSats * MAX_SWAP_PROVIDER_FEE_BPS) return false;
  let providerFeeTotal = 0n;
  let nonClampedFeeTotal = 0n;
  for (const output of providerFeeOutputs) {
    providerFeeTotal += output.value;
    if (output.value !== dustFloorForScript(output.script)) nonClampedFeeTotal += output.value;
  }
  if (nonClampedFeeTotal === providerFeeTotal) {
    return depositValue + providerFeeTotal === amountSats;
  }
  return (
    depositValue + nonClampedFeeTotal <= amountSats && depositValue + providerFeeTotal >= amountSats
  );
}

function getSwapTrackingMemoBytes(memo: unknown) {
  if (memo === undefined) return undefined;
  if (typeof memo === "string") {
    if (/^=\|lifi[0-9a-f]+$/i.test(memo)) return Buffer.from(memo, "utf8");
    if (/^hex:[0-9a-f]{42}$/i.test(memo)) {
      const bytes = Buffer.from(memo.slice(4), "hex");
      if (/^[0-9a-f]{7};=\|lifi[\s\S]{7}$/.test(bytes.toString("latin1"))) return bytes;
    }
  }
  throw new Error("Invalid approved Bitcoin multisig swap tracking memo");
}

function getSwapOutputs(
  outputs: bitcoin.Psbt["txOutputs"],
  recipientIndex: number,
  recipientScript: Uint8Array,
  memo: string | undefined,
  changeScript: Uint8Array | undefined,
) {
  const memoBytes = getSwapTrackingMemoBytes(memo);
  let memoFound = false;
  let changeIndex: number | undefined;
  let providerFeeCount = 0;
  const providerFeeOutputs: { script: Uint8Array; value: bigint }[] = [];
  for (const [index, output] of outputs.entries()) {
    if (index === recipientIndex) continue;
    if (output.script[0] === bitcoin.opcodes.OP_RETURN) {
      const chunks = bitcoin.script.decompile(output.script);
      const payload = chunks?.[1];
      if (
        memoFound ||
        !memoBytes ||
        output.value !== 0n ||
        chunks?.length !== 2 ||
        !(payload instanceof Uint8Array) ||
        !matchScript(payload, memoBytes)
      ) {
        throw new Error("Bitcoin multisig swap tracking memo output mismatch");
      }
      memoFound = true;
      continue;
    }
    if (changeScript !== undefined && matchScript(output.script, changeScript)) {
      if (changeIndex !== undefined) throw new Error("Unexpected Bitcoin multisig swap output");
      changeIndex = index;
      continue;
    }
    if (
      providerFeeCount >= 2 ||
      output.value <= 0n ||
      matchScript(output.script, recipientScript)
    ) {
      throw new Error("Unexpected Bitcoin multisig swap output");
    }
    providerFeeCount += 1;
    providerFeeOutputs.push({ script: output.script, value: output.value });
  }
  if (memoBytes && !memoFound) {
    throw new Error("Missing approved Bitcoin multisig swap tracking memo output");
  }
  if (changeScript !== undefined && changeIndex === undefined) {
    throw new Error("Bitcoin multisig change does not match the approved vault path");
  }
  return { changeIndex, providerFeeOutputs };
}

export function verifyBitcoinMultisigPayment(
  psbt: bitcoin.Psbt,
  paths: readonly string[],
  approval: BitcoinMultisigApproval,
) {
  const { signers, threshold, previousTransactions, recipient, feeSats, changePath, swap } =
    approval;
  if (
    swap !== undefined &&
    (!swap ||
      typeof swap !== "object" ||
      Array.isArray(swap) ||
      (swap.depositAmountSats !== undefined && typeof swap.depositAmountSats !== "bigint"))
  ) {
    throw new Error("Invalid Bitcoin multisig swap approval");
  }
  if (
    !Number.isInteger(threshold) ||
    threshold < 1 ||
    threshold > signers.length ||
    signers.length > 16
  ) {
    throw new Error("Invalid Bitcoin multisig policy threshold");
  }
  if (
    !psbt.inputCount ||
    psbt.inputCount !== paths.length ||
    psbt.inputCount !== previousTransactions.length
  ) {
    throw new Error(
      "Bitcoin multisig input paths and previous transactions must match input count",
    );
  }

  const keys = signers.map((origin) => {
    if (
      !/^m(?:\/(?:0|[1-9]\d*)'?)*$/.test(origin.baseDerivationPath) ||
      !/^[\da-fA-F]{8}$/.test(origin.masterFingerprint)
    ) {
      throw new Error("Invalid Bitcoin multisig key origin");
    }
    const account = HDKey.fromExtendedKey(origin.extendedPublicKey);
    if (account.privateKey || account.depth !== origin.baseDerivationPath.split("/").length - 1) {
      throw new Error("Expected a Bitcoin multisig account xpub at the specified depth");
    }
    return { origin, account };
  });

  const derivePayment = (path: string) => {
    if (!isVaultPath(path)) throw new Error("Invalid Bitcoin multisig derivation path");
    const derivations = keys.map(({ origin, account }) => ({
      masterFingerprint: Buffer.from(origin.masterFingerprint, "hex"),
      pubkey: account.derive(`m/${path}`).publicKey!,
      path: `${origin.baseDerivationPath}/${path}`,
    }));
    const pubkeys = derivations.map(({ pubkey }) => pubkey).sort(Buffer.compare);
    if (new Set(pubkeys.map((key) => Buffer.from(key).toString("hex"))).size !== keys.length) {
      throw new Error("Duplicate Bitcoin multisig signer key");
    }
    const witnessScript = bitcoin.payments.p2ms({ m: threshold, pubkeys }).output!;
    const witnessProgram = bitcoin.payments.p2wsh({ redeem: { output: witnessScript } }).output!;
    const script = bitcoin.payments.p2sh({ redeem: { output: witnessProgram } }).output!;
    return { derivations, witnessScript, witnessProgram, script };
  };

  let total = 0n;
  const inputs = psbt.txInputs.map(({ hash, index }, inputIndex) => {
    const expected = derivePayment(paths[inputIndex]!);
    const previous = bitcoin.Transaction.fromHex(previousTransactions[inputIndex]!);
    const prevout = previous.outs[index];
    const input = psbt.data.inputs[inputIndex]!;
    if (!matchScript(hash, previous.getHash()) || !prevout || prevout.value <= 0n) {
      throw new Error(`Bitcoin multisig previous output mismatch for input ${inputIndex}`);
    }
    if (
      !matchScript(prevout.script, expected.script) ||
      !input.witnessUtxo ||
      !matchScript(input.witnessUtxo.script, prevout.script) ||
      !matchScript(input.redeemScript, expected.witnessProgram) ||
      !matchScript(input.witnessScript, expected.witnessScript)
    ) {
      throw new Error(`Bitcoin multisig input ${inputIndex} scripts do not match the vault path`);
    }
    if (
      input.witnessUtxo.value !== prevout.value ||
      (input.nonWitnessUtxo && !matchScript(input.nonWitnessUtxo, previous.toBuffer()))
    ) {
      throw new Error(
        `Bitcoin multisig previous output amount or transaction mismatch for input ${inputIndex}`,
      );
    }
    if (
      input.finalScriptSig ||
      input.finalScriptWitness ||
      (input.sighashType !== undefined && input.sighashType !== bitcoin.Transaction.SIGHASH_ALL)
    ) {
      throw new Error(`Unsupported Bitcoin multisig signing metadata for input ${inputIndex}`);
    }
    total += prevout.value;
    return { ...expected, previousTransaction: previous.toBuffer() };
  });

  const outputs = psbt.txOutputs;
  const recipientScript = recipientToOutputScript(recipient.address);
  const expectedChange =
    swap !== undefined && changePath !== undefined ? derivePayment(changePath) : undefined;
  const recipientIndex =
    swap === undefined
      ? 0
      : outputs.findIndex(({ script }) => matchScript(script, recipientScript));
  const destination = outputs[recipientIndex];
  if (
    recipient.amountSats <= 0n ||
    destination === undefined ||
    destination.value <= 0n ||
    !matchScript(destination.script, recipientScript)
  ) {
    throw new Error("Bitcoin multisig recipient or amount mismatch");
  }
  const swapOutputs =
    swap === undefined
      ? undefined
      : getSwapOutputs(outputs, recipientIndex, recipientScript, swap.memo, expectedChange?.script);
  const paidToRecipient =
    swapOutputs === undefined
      ? destination.value === recipient.amountSats
      : matchesApprovedSwapAmount(
          destination.value,
          recipient.amountSats,
          swapOutputs.providerFeeOutputs,
          swap!.depositAmountSats,
        );
  if (!paidToRecipient) {
    throw new Error("Bitcoin multisig recipient or amount mismatch");
  }
  if (feeSats < 0n || total - outputs.reduce((sum, output) => sum + output.value, 0n) !== feeSats) {
    throw new Error("Bitcoin multisig fee mismatch");
  }
  if (swap === undefined && outputs.length !== (changePath === undefined ? 1 : 2)) {
    throw new Error("Unexpected number of Bitcoin multisig outputs");
  }
  const changeIndex =
    swap === undefined ? (changePath === undefined ? undefined : 1) : swapOutputs!.changeIndex;
  if (changeIndex === undefined && changePath === undefined) {
    return { inputs };
  }
  if (changeIndex === undefined || changePath === undefined) {
    throw new Error("Bitcoin multisig change does not match the approved vault path");
  }
  const change = expectedChange ?? derivePayment(changePath);
  const changeOutput = outputs[changeIndex]!;
  if (!matchScript(changeOutput.script, change.script) || changeOutput.value <= 0n) {
    throw new Error("Bitcoin multisig change does not match the approved vault path");
  }
  return { inputs, change: { ...change, outputIndex: changeIndex } };
}
