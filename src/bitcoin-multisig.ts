import { HDKey } from "@scure/bip32";
import * as bitcoin from "bitcoinjs-lib-v7";
import { Buffer } from "buffer";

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
  swap?: { memo?: string };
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

function getSwapChangeIndex(
  outputs: bitcoin.Psbt["txOutputs"],
  recipientIndex: number,
  memo: string | undefined,
) {
  if (memo !== undefined && (typeof memo !== "string" || !/^=\|lifi[0-9a-f]+$/i.test(memo))) {
    throw new Error("Invalid approved Bitcoin multisig swap tracking memo");
  }
  const memoBytes = memo === undefined ? undefined : Buffer.from(memo);
  let memoFound = false;
  let changeIndex: number | undefined;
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
    if (changeIndex !== undefined || matchScript(output.script, outputs[recipientIndex]!.script)) {
      throw new Error("Unexpected Bitcoin multisig swap output");
    }
    changeIndex = index;
  }
  if (memoBytes && !memoFound) {
    throw new Error("Missing approved Bitcoin multisig swap tracking memo output");
  }
  return changeIndex;
}

export function verifyBitcoinMultisigPayment(
  psbt: bitcoin.Psbt,
  paths: readonly string[],
  approval: BitcoinMultisigApproval,
) {
  const { signers, threshold, previousTransactions, recipient, feeSats, changePath, swap } =
    approval;
  if (swap !== undefined && (!swap || typeof swap !== "object" || Array.isArray(swap))) {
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
  const recipientScript = bitcoin.address.toOutputScript(recipient.address);
  const recipientIndex =
    swap === undefined
      ? 0
      : outputs.findIndex(({ script }) => matchScript(script, recipientScript));
  const destination = outputs[recipientIndex];
  if (
    recipient.amountSats <= 0n ||
    destination?.value !== recipient.amountSats ||
    !matchScript(destination.script, recipientScript)
  ) {
    throw new Error("Bitcoin multisig recipient or amount mismatch");
  }
  if (feeSats < 0n || total - outputs.reduce((sum, output) => sum + output.value, 0n) !== feeSats) {
    throw new Error("Bitcoin multisig fee mismatch");
  }
  if (swap === undefined && outputs.length !== (changePath === undefined ? 1 : 2)) {
    throw new Error("Unexpected number of Bitcoin multisig outputs");
  }
  const changeIndex =
    swap === undefined
      ? changePath === undefined
        ? undefined
        : 1
      : getSwapChangeIndex(outputs, recipientIndex, swap.memo);
  if (changeIndex === undefined && changePath === undefined) {
    return { inputs };
  }
  if (changeIndex === undefined || changePath === undefined) {
    throw new Error("Bitcoin multisig change does not match the approved vault path");
  }
  const change = derivePayment(changePath);
  const changeOutput = outputs[changeIndex]!;
  if (!matchScript(changeOutput.script, change.script) || changeOutput.value <= 0n) {
    throw new Error("Bitcoin multisig change does not match the approved vault path");
  }
  return { inputs, change: { ...change, outputIndex: changeIndex } };
}
