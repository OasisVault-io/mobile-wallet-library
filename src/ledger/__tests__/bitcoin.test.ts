import { Buffer } from "buffer";
import { HDKey } from "@scure/bip32";
import * as bitcoin from "bitcoinjs-lib-v7";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Psbt as LedgerPeerPsbt } from "bitcoinjs-lib";
import { ecdsaVerify } from "secp256k1";
import {
  fixtureKey,
  multisigCases,
  multisigFixture,
  multisigSwapFixture,
  signFixtureInput,
} from "../../__fixtures__/bitcoin-multisig";
import { createLedgerBitcoinClient } from "../bitcoin";

const signerMocks = vi.hoisted(() => ({
  SignerBtcBuilder: vi.fn(),
  WalletPolicy: vi.fn(),
  build: vi.fn(),
  signer: {
    getExtendedPublicKey: vi.fn(),
    getMasterFingerprint: vi.fn(),
    getWalletAddress: vi.fn(),
    registerWallet: vi.fn(),
    signMessage: vi.fn(),
    signPsbt: vi.fn(),
  },
}));

vi.mock("@ledgerhq/device-signer-kit-bitcoin", () => ({
  SignerBtcBuilder: signerMocks.SignerBtcBuilder,
  WalletPolicy: signerMocks.WalletPolicy,
}));

vi.mock("../../crypto", () => ({
  byteArrayToHexString: (byteArray: Uint8Array) =>
    Array.from(byteArray, (byte) => ("0" + (byte & 0xff).toString(16)).slice(-2)).join(""),
}));

const createClient = () => {
  const getDmk = vi.fn(() => ({ id: "dmk" }));
  const getSessionId = vi.fn(() => "session-id");
  const normalizeDerivationPath = vi.fn((derivationPath: string) =>
    derivationPath.replace(/^m\//, "").replace(/^\//, ""),
  );
  const waitForLedgerAction = vi.fn(async (action: any) => action.output);

  return {
    client: createLedgerBitcoinClient({
      getDmk: getDmk as any,
      getSessionId: getSessionId as any,
      normalizeDerivationPath,
      waitForLedgerAction,
    }),
    getDmk,
    getSessionId,
    normalizeDerivationPath,
    waitForLedgerAction,
  };
};

const createPsbtFixture = () => {
  const seed = Uint8Array.from(Array.from({ length: 32 }, (_, index) => index + 1));
  const accountNode = HDKey.fromMasterSeed(seed).derive("m/49'/0'/0'");
  const childNode = accountNode.derive("m/0/0");

  if (!childNode.publicKey) {
    throw new Error("Expected child public key");
  }

  const pubkey = Buffer.from(childNode.publicKey);
  const payment = bitcoin.payments.p2wpkh({
    network: bitcoin.networks.bitcoin,
    pubkey,
  });

  if (!payment.output) {
    throw new Error("Expected payment output");
  }

  const psbt = new bitcoin.Psbt({ network: bitcoin.networks.bitcoin });
  psbt.addInput({
    hash: "00".repeat(32),
    index: 0,
    witnessUtxo: {
      script: payment.output,
      value: 100000n,
    },
  });
  psbt.addOutput({
    script: payment.output,
    value: 90000n,
  });

  return {
    childPublicKey: pubkey,
    partialSignature: Buffer.from(`30440220${"11".repeat(32)}0220${"22".repeat(32)}01`, "hex"),
    psbtHex: psbt.toHex(),
    xpub: accountNode.publicExtendedKey,
  };
};

describe("createLedgerBitcoinClient", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    signerMocks.build.mockReturnValue(signerMocks.signer);
    signerMocks.SignerBtcBuilder.mockImplementation(function SignerBtcBuilder() {
      return {
        build: signerMocks.build,
      };
    });
    signerMocks.WalletPolicy.mockImplementation(function WalletPolicy(
      label: string,
      policy: string,
      signerInfo: string[],
    ) {
      return {
        label,
        policy,
        signerInfo,
      };
    });
  });

  it("reads the default Bitcoin account xpub through the connected Ledger session", async () => {
    const { client, getDmk, getSessionId, normalizeDerivationPath, waitForLedgerAction } =
      createClient();
    const options = { onStateChange: vi.fn() };
    const action = { output: { extendedPublicKey: "xpub-ledger" } };

    signerMocks.signer.getExtendedPublicKey.mockReturnValue(action);

    await expect(client.getExtendedPublicKey(options)).resolves.toBe("xpub-ledger");
    expect(getDmk).toHaveBeenCalledOnce();
    expect(getSessionId).toHaveBeenCalledOnce();
    expect(signerMocks.SignerBtcBuilder).toHaveBeenCalledWith({
      dmk: { id: "dmk" },
      sessionId: "session-id",
    });
    expect(normalizeDerivationPath).toHaveBeenCalledWith("m/49'/0'/0'");
    expect(signerMocks.signer.getExtendedPublicKey).toHaveBeenCalledWith("49'/0'/0'");
    expect(waitForLedgerAction).toHaveBeenCalledWith(action, options);
  });

  it("reads the master fingerprint as lowercase hex", async () => {
    const { client } = createClient();
    const action = {
      output: {
        masterFingerprint: Uint8Array.from([0xde, 0xad, 0xbe, 0xef]),
      },
    };

    signerMocks.signer.getMasterFingerprint.mockReturnValue(action);

    await expect(client.getMasterFingerprint()).resolves.toBe("deadbeef");
  });

  it("signs messages and converts Ledger recovery headers to compact format", async () => {
    const { client, waitForLedgerAction } = createClient();
    const options = { onStateChange: vi.fn() };
    const signature = {
      r: `0x${"11".repeat(32)}`,
      s: `0x${"22".repeat(32)}`,
      v: 27,
    };
    const action = { output: signature };
    const expectedSignature = Buffer.concat([
      Buffer.from([31]),
      Buffer.from("11".repeat(32), "hex"),
      Buffer.from("22".repeat(32), "hex"),
    ]).toString("base64");

    signerMocks.signer.signMessage.mockReturnValue(action);

    await expect(client.signMessage("hello", "m/49'/0'/0'/0/1", options)).resolves.toBe(
      expectedSignature,
    );
    expect(signerMocks.signer.signMessage).toHaveBeenCalledWith("49'/0'/0'/0/1", "hello");
    expect(waitForLedgerAction).toHaveBeenCalledWith(action, options);
  });

  it("rejects Bitcoin transaction signing without input derivation paths", async () => {
    const { client } = createClient();

    await expect(
      client.signTransaction({
        transaction: {
          psbtHex: "00",
          derivationPaths: "",
        },
        signer: {
          id: "signer-id",
          signerId: "ledger-signer-id",
          policyHmac: null,
          masterFingerprint: "deadbeef",
          extendedPublicKey: "xpub",
          baseDerivationPath: "m/49'/0'/0'",
        },
        wallet: {
          label: "Vault",
          policy: "wsh(sortedmulti(2,@0/**,@1/**))",
          signers: [],
        },
      }),
    ).rejects.toThrow("Bitcoin derivation paths are required");
    expect(signerMocks.signer.registerWallet).not.toHaveBeenCalled();
    expect(signerMocks.signer.signPsbt).not.toHaveBeenCalled();
  });

  it("registers the wallet policy and appends Ledger PSBT signatures", async () => {
    const { client, waitForLedgerAction } = createClient();
    const fixture = createPsbtFixture();
    const options = { onStateChange: vi.fn() };
    const registeredWallet = { id: "registered-wallet" };
    const registerAction = { output: registeredWallet };
    const signAction = {
      output: [
        {
          inputIndex: 0,
          pubkey: fixture.childPublicKey,
          signature: fixture.partialSignature,
        },
      ],
    };

    signerMocks.signer.registerWallet.mockReturnValue(registerAction);
    signerMocks.signer.signPsbt.mockReturnValue(signAction);

    const signedPsbtHex = await client.signTransaction(
      {
        transaction: {
          derivationPaths: "0/0",
          psbtHex: fixture.psbtHex,
        },
        signer: {
          id: "signer-id",
          signerId: "ledger-signer-id",
          policyHmac: null,
          masterFingerprint: "deadbeef",
          extendedPublicKey: fixture.xpub,
          baseDerivationPath: "m/49'/0'/0'",
        },
        wallet: {
          label: "Vault #1 🚀",
          policy: "wsh(sortedmulti(2,@0/**,@1/**))",
          signers: [
            {
              baseDerivationPath: "m/49'/0'/0'",
              masterFingerprint: "deadbeef",
              extendedPublicKey: fixture.xpub,
            },
          ],
        },
      },
      options,
    );

    expect(signerMocks.WalletPolicy).toHaveBeenCalledWith(
      "Vault 1",
      "wsh(sortedmulti(2,@0/**,@1/**))",
      [`[deadbeef/49'/0'/0']${fixture.xpub}`],
    );
    expect(signerMocks.signer.registerWallet).toHaveBeenCalledWith(
      signerMocks.WalletPolicy.mock.results[0]?.value,
    );
    expect(signerMocks.signer.signPsbt).toHaveBeenCalledWith(registeredWallet, expect.any(String));
    expect(waitForLedgerAction).toHaveBeenCalledWith(registerAction, options);
    expect(waitForLedgerAction).toHaveBeenCalledWith(signAction, options);

    const devicePsbt = bitcoin.Psbt.fromBase64(signerMocks.signer.signPsbt.mock.calls[0]?.[1], {
      network: bitcoin.networks.bitcoin,
    });
    const derivation = devicePsbt.data.inputs[0]?.bip32Derivation?.[0];
    expect(Buffer.from(derivation?.masterFingerprint ?? []).toString("hex")).toBe("deadbeef");
    expect(Buffer.from(derivation?.pubkey ?? []).toString("hex")).toBe(
      fixture.childPublicKey.toString("hex"),
    );
    expect(derivation?.path).toBe("m/49'/0'/0'/0/0");

    const signedPsbt = bitcoin.Psbt.fromHex(signedPsbtHex, {
      network: bitcoin.networks.bitcoin,
    });
    const partialSignature = signedPsbt.data.inputs[0]?.partialSig?.[0];
    expect(Buffer.from(partialSignature?.pubkey ?? []).toString("hex")).toBe(
      fixture.childPublicKey.toString("hex"),
    );
    expect(Buffer.from(partialSignature?.signature ?? []).toString("hex")).toBe(
      fixture.partialSignature.toString("hex"),
    );
  });

  function multisigParams(paths: string[], changePath?: string, isSwap = false) {
    const { psbt, multisig } = isSwap
      ? multisigSwapFixture({ changePath })
      : multisigFixture(paths, changePath);
    return {
      transaction: { psbtHex: psbt.toHex(), derivationPaths: paths.join(",") },
      signer: { ...multisig.signers[0]!, id: "signer", signerId: "ledger", policyHmac: null },
      wallet: {
        label: "Vault",
        policy: "sh(wsh(sortedmulti(2,@0/**,@1/**,@2/**)))",
        signers: multisig.signers,
      },
      multisig,
    };
  }

  it.each([
    ...multisigCases.map((entry) => ({ ...entry, isSwap: false, changeIndex: 1 })),
    {
      name: "swap with a non-first deposit",
      paths: ["1/3", "0/15"],
      changePath: "1/4",
      isSwap: true,
      changeIndex: 0,
    },
  ])(
    "preserves the submitted proposal maps and assembles a Ledger quorum for $name",
    async ({ paths, changePath, isSwap, changeIndex }) => {
      const { client } = createClient();
      const params = multisigParams(paths, changePath, isSwap);
      const proposal = bitcoin.Psbt.fromHex(params.transaction.psbtHex);
      if (isSwap) signFixtureInput(proposal, 1, 0, paths[0]!);
      params.transaction.psbtHex = proposal.toHex();
      const registeredWallet = { id: "registered-wallet" };
      const changeAddress = proposal.txOutputs[changeIndex]?.address;
      signerMocks.signer.getWalletAddress.mockReturnValue({ output: { address: changeAddress } });
      signerMocks.signer.registerWallet.mockReturnValue({ output: registeredWallet });
      signerMocks.signer.signPsbt.mockImplementation((_wallet, payload: string) => {
        const devicePsbt = bitcoin.Psbt.fromBase64(payload);
        return {
          output: paths.map((path, inputIndex) => {
            signFixtureInput(devicePsbt, 0, inputIndex, path);
            const signature = devicePsbt.data.inputs[inputIndex]!.partialSig!.at(-1)!;
            return { inputIndex, ...signature };
          }),
        };
      });

      const result = await client.signTransaction(params);
      if (changePath) {
        expect(signerMocks.signer.getWalletAddress).toHaveBeenCalledWith(
          registeredWallet,
          Number(changePath.slice(2)),
          { checkOnDevice: true, change: changePath.startsWith("1/") },
        );
      } else {
        expect(signerMocks.signer.getWalletAddress).not.toHaveBeenCalled();
      }
      const devicePsbt = LedgerPeerPsbt.fromBase64(signerMocks.signer.signPsbt.mock.calls[0]![1]);
      expect(
        devicePsbt.data.inputs.map((input) => input.bip32Derivation?.map((item) => item.path)),
      ).toEqual(paths.map((path) => Array(3).fill(`m/49'/0'/0'/${path}`)));
      expect(
        devicePsbt.data.inputs.map(({ nonWitnessUtxo }) => nonWitnessUtxo?.toString("hex")),
      ).toEqual(params.multisig.previousTransactions);
      expect(
        devicePsbt.data.outputs.map(({ bip32Derivation }) =>
          bip32Derivation?.map(({ path }) => path),
        ),
      ).toEqual(
        proposal.txOutputs.map((_, index) =>
          changePath && index === changeIndex
            ? Array(3).fill(`m/49'/0'/0'/${changePath}`)
            : undefined,
        ),
      );

      const original = LedgerPeerPsbt.fromHex(params.transaction.psbtHex);
      const submitted = LedgerPeerPsbt.fromHex(result);
      expect(submitted.data.outputs).toEqual(original.data.outputs);
      expect(submitted.txOutputs).toEqual(original.txOutputs);
      expect(submitted.data.inputs.map(({ partialSig: _partialSig, ...input }) => input)).toEqual(
        original.data.inputs.map(({ partialSig: _partialSig, ...input }) => input),
      );
      expect(
        submitted.data.inputs.map(({ partialSig }) => partialSig?.map(({ pubkey }) => pubkey)),
      ).toEqual(
        paths.map((path, index) => [
          ...(original.data.inputs[index]!.partialSig ?? []).map(({ pubkey }) => pubkey),
          Buffer.from(fixtureKey(0, path).publicKey!),
        ]),
      );
      const cosigner = bitcoin.Psbt.fromHex(params.transaction.psbtHex);
      paths.forEach((path, index) => {
        if (!isSwap || index !== 0) signFixtureInput(cosigner, 1, index, path);
      });
      const signed = submitted.combine(LedgerPeerPsbt.fromHex(cosigner.toHex()));
      expect(
        signed.validateSignaturesOfAllInputs((key, hash, sig) => ecdsaVerify(sig, hash, key)),
      ).toBe(true);
      signed.finalizeAllInputs();
      expect(signed.getFee()).toBe(1000);
      expect(signed.extractTransaction().outs).toEqual(
        devicePsbt.txOutputs.map(({ script, value }) => ({ script, value })),
      );
    },
  );

  it.each(["wrong policy", "wrong change", "wrong amount", "wrong derivation metadata"])(
    "rejects %s before asking the Ledger to register or sign",
    async (variant) => {
      const { client } = createClient();
      const params = multisigParams(["0/15", "1/3"], "1/4");
      if (variant === "wrong policy")
        params.wallet.policy = "sh(wsh(sortedmulti(1,@0/**,@1/**,@2/**)))";
      if (variant === "wrong change") params.multisig.changePath = "0/4";
      if (variant === "wrong amount") params.multisig.recipient.amountSats += 1n;
      if (variant === "wrong derivation metadata") {
        const psbt = bitcoin.Psbt.fromHex(params.transaction.psbtHex);
        const key = params.signer;
        psbt.updateOutput(1, {
          bip32Derivation: [
            {
              masterFingerprint: Buffer.from(key.masterFingerprint, "hex"),
              pubkey: fixtureKey(0, "1/4").publicKey!,
              path: `${key.baseDerivationPath}/1/5`,
            },
          ],
        });
        params.transaction.psbtHex = psbt.toHex();
      }
      await expect(client.signTransaction(params)).rejects.toThrow(/policy|change|recipient/);
      expect(signerMocks.signer.registerWallet).not.toHaveBeenCalled();
      expect(signerMocks.signer.signPsbt).not.toHaveBeenCalled();
    },
  );

  it("rejects a signature returned for the expected key over a different payment", async () => {
    const { client } = createClient();
    const paths = ["0/15"];
    const params = multisigParams(paths, "1/4");
    const approved = bitcoin.Psbt.fromHex(params.transaction.psbtHex);
    signerMocks.signer.getWalletAddress.mockReturnValue({
      output: { address: approved.txOutputs[1]!.address },
    });
    const other = multisigFixture(paths, "1/5").psbt;
    signFixtureInput(other, 0, 0, paths[0]!);
    signerMocks.signer.registerWallet.mockReturnValue({ output: {} });
    signerMocks.signer.signPsbt.mockReturnValue({
      output: [{ inputIndex: 0, ...other.data.inputs[0]!.partialSig![0] }],
    });
    await expect(client.signTransaction(params)).rejects.toThrow(
      "Invalid Ledger Bitcoin multisig signature",
    );
  });

  it("rejects a change address mismatch reported by the device before asking for a signature", async () => {
    const { client } = createClient();
    const paths = ["0/15"];
    const params = multisigParams(paths, "0/16");
    signerMocks.signer.registerWallet.mockReturnValue({ output: {} });
    signerMocks.signer.getWalletAddress.mockReturnValue({
      output: { address: multisigFixture(paths, "1/16").psbt.txOutputs[1]!.address },
    });
    await expect(client.signTransaction(params)).rejects.toThrow(/Ledger change address/);
    expect(signerMocks.signer.signPsbt).not.toHaveBeenCalled();
  });
});
