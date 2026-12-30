import {
  DeviceActionStatus,
  type ConnectedDevice,
  type DeviceActionIntermediateValue,
  type DeviceManagementKit,
  type ExecuteDeviceActionReturnType,
  type DeviceSessionId,
  type DiscoveredDevice,
  DeviceManagementKitBuilder,
  DeviceModelId,
  DeviceStatus,
  ConsoleLogger,
  OpenAppDeviceAction,
} from "@ledgerhq/device-management-kit";
import { RNBleTransportFactory } from "@ledgerhq/device-transport-kit-react-native-ble";
import { speculosTransportFactory } from "@ledgerhq/device-transport-kit-speculos";
import { BehaviorSubject, firstValueFrom, type Observable, type Subscription } from "rxjs";
import { filter, take } from "rxjs/operators";
import { PermissionsAndroid, Platform } from "react-native";
import { BleManager, State } from "react-native-ble-plx";
import {
  createLedgerBitcoinClient,
  type LedgerBitcoinTransactionParams,
} from "./bitcoin";
import { createLedgerEthereumClient } from "./ethereum";

export type { BitcoinSigner, LedgerBitcoinTransactionParams } from "./bitcoin";

/** Chain whose Ledger app selects a dedicated Speculos emulator instance. */
export type LedgerSpeculosChain = "bitcoin" | "ethereum";

/** Configuration that routes Ledger traffic to a Speculos emulator instead of Bluetooth. */
export type LedgerSpeculosConfig = {
  /** Base URL of the Speculos HTTP API, e.g. `http://127.0.0.1:5050`. */
  url: string;
  /**
   * Optional per-chain Speculos URLs. When a chain is configured with a URL
   * different from the active one, the service reconnects to that emulator
   * before opening the chain's app or running a chain-scoped action.
   */
  chainUrls?: Partial<Record<LedgerSpeculosChain, string>>;
  /** Emulated device model. Defaults to `DeviceModelId.STAX`. */
  model?: DeviceModelId;
  /** Optional bearer token for authenticated Speculos APIs. */
  bearerToken?: string;
};

/** Progress state emitted while a Ledger device action is running. */
export type LedgerActionState = {
  /** Device action status from Ledger's device management kit. */
  status: DeviceActionStatus;
  /** User interaction currently required on the Ledger device, when available. */
  requiredUserInteraction?: string;
  /** Chain-specific action step, when available. */
  step?: string;
};

/** Options shared by Ledger operations that can report action progress. */
export type LedgerActionOptions = {
  /** Called whenever the Ledger action status changes. */
  onStateChange?: (state: LedgerActionState) => void;
};

/** Options for Bluetooth Ledger discovery. */
export type LedgerDiscoveryOptions = {
  /** Called when one or more Ledger devices are found. */
  onDevicesFound?: (devices: DiscoveredDevice[]) => void;
  /** Called when discovery fails after it has started. */
  onError?: (error: Error) => void;
};

/** Current Ledger connection/discovery lifecycle state. */
export type LedgerSessionStatus =
  | "connected"
  | "disconnected"
  | "discovering"
  | "error"
  | "idle";

/** Snapshot of the current Ledger session state. */
export type LedgerSessionState = {
  /** Connected or recently disconnected Ledger device. */
  device: ConnectedDevice | null;
  /** Last session error, when any. */
  error: Error | null;
  /** Current session lifecycle status. */
  status: LedgerSessionStatus;
};

const BLE_MANAGER_DESTROYED_ERROR = "BleManager was destroyed";
const BLUETOOTH_RESET_ERROR_MESSAGE =
  "Bluetooth connection was reset. Please try scanning again.";
const LEDGER_DISCONNECTED_ERROR_MESSAGE =
  "Ledger disconnected. Reconnect to continue.";
const DEFAULT_SPECULOS_MODEL = DeviceModelId.STAX;

const resolveSpeculosModel = (value?: string): DeviceModelId => {
  const models = Object.values(DeviceModelId) as string[];

  if (value && models.includes(value)) {
    return value as DeviceModelId;
  }

  return DEFAULT_SPECULOS_MODEL;
};

const SPECULOS_DEVICE_ID = "SpeculosID";

const LOOPBACK_SPECULOS_HOSTNAMES = new Set([
  "127.0.0.1",
  "localhost",
  "::1",
  "[::1]",
]);

/**
 * Returns true when `rawUrl` is a well-formed http(s) URL that targets a
 * loopback host without embedded credentials.
 */
export function isValidLoopbackSpeculosUrl(rawUrl: string): boolean {
  let parsed: URL;

  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }

  if (parsed.username || parsed.password) {
    return false;
  }

  return LOOPBACK_SPECULOS_HOSTNAMES.has(parsed.hostname.toLowerCase());
}

/** Returns true when the Expo app environment is explicitly production. */
export function isProductionAppEnv(): boolean {
  return process.env.EXPO_PUBLIC_APP_ENV === "production";
}

const getSpeculosChainForApp = (appName: string): LedgerSpeculosChain | null => {
  const normalized = appName.trim().toLowerCase();

  if (normalized === "bitcoin") {
    return "bitcoin";
  }

  if (normalized === "ethereum") {
    return "ethereum";
  }

  return null;
};

const getSpeculosConfigFromEnv = (): LedgerSpeculosConfig | null => {
  if (isProductionAppEnv()) {
    return null;
  }

  const legacyUrl = process.env.EXPO_PUBLIC_LEDGER_SPECULOS_URL;
  const btcUrl = process.env.EXPO_PUBLIC_LEDGER_SPECULOS_BTC_URL || legacyUrl;
  const ethUrl = process.env.EXPO_PUBLIC_LEDGER_SPECULOS_ETH_URL || legacyUrl;
  // Initial discovery URL: the legacy single URL when set, otherwise the
  // Bitcoin emulator and finally Ethereum's.
  const url = legacyUrl || btcUrl || ethUrl;

  if (!url) {
    return null;
  }

  const candidateUrls = [url, btcUrl, ethUrl].filter(
    (candidate): candidate is string => Boolean(candidate),
  );

  if (candidateUrls.some((candidate) => !isValidLoopbackSpeculosUrl(candidate))) {
    return null;
  }

  return {
    url,
    chainUrls: {
      bitcoin: btcUrl ?? url,
      ethereum: ethUrl ?? url,
    },
    model: resolveSpeculosModel(process.env.EXPO_PUBLIC_LEDGER_SPECULOS_MODEL),
    bearerToken: process.env.EXPO_PUBLIC_LEDGER_SPECULOS_BEARER_TOKEN || undefined,
  };
};
const initialLedgerSessionState: LedgerSessionState = {
  device: null,
  error: null,
  status: "idle",
};

/** Error thrown when a Ledger device disconnects during an operation. */
export class LedgerDeviceDisconnectedError extends Error {
  constructor(message = LEDGER_DISCONNECTED_ERROR_MESSAGE) {
    super(message);
    this.name = "LedgerDeviceDisconnectedError";
  }
}

/** Returns true when `error` is a Ledger disconnection error. */
export function isLedgerDeviceDisconnectedError(error: unknown) {
  return error instanceof LedgerDeviceDisconnectedError;
}

class LedgerService {
  private bleManagerForState: BleManager | null = null;
  private discoverySubscription: Subscription | null = null;
  private stateSubscription: Subscription | null = null;
  private currentSessionId: DeviceSessionId | null = null;
  private dmkInstance: DeviceManagementKit | null = null;
  private speculosConfigOverride: LedgerSpeculosConfig | null | undefined;
  private speculosTargetUrl: string | null = null;
  private discoveryRunId = 0;
  private isDisconnecting = false;
  private sessionStateSubject = new BehaviorSubject<LedgerSessionState>(
    initialLedgerSessionState,
  );
  private sessionDevice: ConnectedDevice | null = null;
  private bitcoinLedger = createLedgerBitcoinClient({
    getDmk: () => this.getDmk(),
    getSessionId: () => this.getCurrentSessionId(),
    normalizeDerivationPath: (derivationPath) =>
      this.normalizeLedgerDerivationPath(derivationPath),
    waitForLedgerAction: (action, options) =>
      this.waitForLedgerAction(action, options),
  });
  private ethereumLedger = createLedgerEthereumClient({
    getDmk: () => this.getDmk(),
    getSessionId: () => this.getCurrentSessionId(),
    normalizeDerivationPath: (derivationPath) =>
      this.normalizeLedgerDerivationPath(derivationPath),
    waitForLedgerAction: (action, options) =>
      this.waitForLedgerAction(action, options),
  });

  private getSpeculosConfig(): LedgerSpeculosConfig | null {
    const base =
      this.speculosConfigOverride !== undefined
        ? this.speculosConfigOverride
        : getSpeculosConfigFromEnv();

    if (!base) {
      return null;
    }

    if (!this.speculosTargetUrl || this.speculosTargetUrl === base.url) {
      return base;
    }

    return { ...base, url: this.speculosTargetUrl };
  }

  /**
   * Routes Ledger traffic to a Speculos emulator, or back to Bluetooth when
   * `null` is passed. Resets the current DMK instance so the next call uses
   * the new transport.
   */
  public configureSpeculos(config: LedgerSpeculosConfig | null) {
    if (config !== null) {
      if (isProductionAppEnv()) {
        throw new Error("Speculos configuration is not allowed in production");
      }

      const urls = [
        config.url,
        ...Object.values(config.chainUrls ?? {}).filter(
          (candidate): candidate is string => candidate !== undefined,
        ),
      ];

      for (const candidate of urls) {
        if (!isValidLoopbackSpeculosUrl(candidate)) {
          throw new Error(`Invalid Speculos URL: ${candidate}`);
        }
      }
    }

    this.speculosConfigOverride = config;
    this.speculosTargetUrl = null;
    this.clearDiscoverySubscription();
    this.clearStateSubscription();
    this.currentSessionId = null;
    this.sessionDevice = null;
    this.setSessionState("idle");
    this.resetDmk();
  }

  private getSpeculosChainUrl(
    config: LedgerSpeculosConfig,
    chain: LedgerSpeculosChain,
  ): string {
    return config.chainUrls?.[chain] ?? config.url;
  }

  /**
   * Ensures the Speculos transport talks to the emulator serving `chain`.
   * When per-chain URLs are configured and differ from the active one, the
   * current session is torn down and reconnected to the synthetic
   * `SpeculosID` device exposed by the chain's Speculos instance.
   */
  private async ensureSpeculosChain(chain: LedgerSpeculosChain): Promise<void> {
    const config = this.getSpeculosConfig();

    if (!config) {
      return;
    }

    const chainUrl = this.getSpeculosChainUrl(config, chain);

    if (chainUrl === config.url) {
      return;
    }

    if (!this.currentSessionId) {
      return;
    }

    await this.reconnectSpeculos(chainUrl);
  }

  private async reconnectSpeculos(url: string): Promise<void> {
    this.clearStateSubscription();
    this.clearDiscoverySubscription();

    const sessionId = this.currentSessionId;
    const dmk = this.dmkInstance;

    this.currentSessionId = null;
    this.sessionDevice = null;

    try {
      if (sessionId && dmk) {
        await dmk.disconnect({ sessionId });
      }
    } catch (error) {
      console.error(error);
    }

    this.speculosTargetUrl = url;
    this.resetDmk();

    const nextDmk = this.getDmk();
    const devices = await firstValueFrom(
      nextDmk
        .listenToAvailableDevices({})
        .pipe(filter((found: DiscoveredDevice[]) => found.length > 0), take(1)),
    );
    const device =
      devices.find((candidate: DiscoveredDevice) => candidate.id === SPECULOS_DEVICE_ID) ??
      devices[0];

    if (!device) {
      throw new Error(`No Speculos device found at ${url}`);
    }

    try {
      this.currentSessionId = await nextDmk.connect({ device });
      const connectedDevice = nextDmk.getConnectedDevice({
        sessionId: this.currentSessionId,
      });

      this.sessionDevice = connectedDevice;
      this.setSessionState("connected", { device: connectedDevice });
      this.stateSubscription = this.monitorDeviceState(this.currentSessionId);
    } catch (error) {
      this.currentSessionId = null;
      this.sessionDevice = null;
      this.resetDmk();
      this.setSessionState("error", { error: this.toError(error) });
      throw this.toError(error);
    }
  }

  private createDmk(): DeviceManagementKit {
    const builder = new DeviceManagementKitBuilder();
    const speculosConfig = this.getSpeculosConfig();

    if (speculosConfig) {
      builder.addTransport(
        speculosTransportFactory(
          speculosConfig.url,
          false,
          speculosConfig.model ?? DEFAULT_SPECULOS_MODEL,
          speculosConfig.bearerToken ? { bearerToken: speculosConfig.bearerToken } : undefined,
        ),
      );
    } else {
      builder.addTransport(RNBleTransportFactory);
    }

    return builder.addLogger(new ConsoleLogger()).build();
  }

  private resetDmk() {
    if (!this.dmkInstance) {
      return;
    }

    try {
      this.dmkInstance.close();
    } catch (error) {
      console.error(error);
    } finally {
      this.dmkInstance = null;
    }
  }

  private getDmk(): DeviceManagementKit {
    if (!this.dmkInstance) {
      this.dmkInstance = this.createDmk();
    }

    return this.dmkInstance;
  }

  private getBleManagerForState(): BleManager {
    if (!this.bleManagerForState) {
      this.bleManagerForState = new BleManager();
    }

    return this.bleManagerForState;
  }

  private destroyBleManagerForState() {
    this.bleManagerForState?.destroy();
    this.bleManagerForState = null;
  }

  private setSessionState(
    status: LedgerSessionStatus,
    options: { device?: ConnectedDevice | null; error?: Error | null } = {},
  ) {
    this.sessionStateSubject.next({
      device:
        options.device !== undefined
          ? options.device
          : status === "connected"
            ? this.sessionDevice
            : null,
      error: options.error ?? null,
      status,
    });
  }

  private createDisconnectedError(error?: unknown) {
    if (error instanceof LedgerDeviceDisconnectedError) {
      return error;
    }

    return new LedgerDeviceDisconnectedError();
  }

  private isBleManagerDestroyedError(message: string) {
    return message.includes(BLE_MANAGER_DESTROYED_ERROR);
  }

  private normalizeActionError(error: unknown) {
    const normalizedError = this.toError(error);

    if (
      isLedgerDeviceDisconnectedError(normalizedError) ||
      this.getSessionState().status === "disconnected"
    ) {
      return this.createDisconnectedError(normalizedError);
    }

    return normalizedError;
  }

  private handleUnexpectedDisconnect(error?: unknown) {
    if (this.isDisconnecting || !this.currentSessionId) {
      return;
    }

    const disconnectedDevice = this.sessionDevice;
    const disconnectedError = this.createDisconnectedError(error);

    this.clearDiscoverySubscription();
    this.clearStateSubscription();
    this.currentSessionId = null;
    this.sessionDevice = null;
    this.resetDmk();
    this.setSessionState("disconnected", {
      device: disconnectedDevice,
      error: disconnectedError,
    });
  }

  private toError(error: unknown): Error {
    if (isLedgerDeviceDisconnectedError(error)) {
      return error;
    }

    if (error instanceof Error) {
      if (this.isBleManagerDestroyedError(error.message)) {
        return new Error(BLUETOOTH_RESET_ERROR_MESSAGE);
      }

      return error;
    }

    return new Error("Unknown Ledger error");
  }

  private wait(delay = 1000): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, delay));
  }

  private normalizeLedgerDerivationPath(derivationPath: string) {
    return derivationPath.replace(/^m\//, "").replace(/^\//, "");
  }

  private getCurrentSessionId(): DeviceSessionId {
    if (!this.currentSessionId) {
      throw new Error("No Ledger device connected");
    }

    return this.currentSessionId;
  }

  private async waitForLedgerAction<
    Output,
    Error = unknown,
    IntermediateValue extends DeviceActionIntermediateValue =
      DeviceActionIntermediateValue,
  >(
    action: ExecuteDeviceActionReturnType<Output, Error, IntermediateValue>,
    options: LedgerActionOptions = {},
  ): Promise<Output> {
    type ActionState = {
      status: DeviceActionStatus.Pending;
      intermediateValue: IntermediateValue;
    };
    const { onStateChange } = options;

    return new Promise<Output>((resolve, reject) => {
      const subscription = action.observable.subscribe({
        next: (state: any) => {
          if (state.status === DeviceActionStatus.Pending) {
            const pendingState = state as ActionState;
            const intermediateValue =
              pendingState.intermediateValue as DeviceActionIntermediateValue & {
                step?: unknown;
              };
            const step =
              typeof intermediateValue.step === "string"
                ? intermediateValue.step
                : undefined;

            onStateChange?.({
              status: state.status,
              requiredUserInteraction:
                intermediateValue.requiredUserInteraction,
              step,
            });
            return;
          }

          onStateChange?.({ status: state.status });

          if (state.status === DeviceActionStatus.Completed) {
            subscription.unsubscribe();
            resolve(state.output as Output);
            return;
          }

          if (state.status === DeviceActionStatus.Error) {
            subscription.unsubscribe();
            reject(this.normalizeActionError(state.error));
            return;
          }

          if (state.status === DeviceActionStatus.Stopped) {
            subscription.unsubscribe();
            reject(new Error("Ledger action was stopped"));
          }
        },
        error: (error: Error) => {
          subscription.unsubscribe();
          action.cancel();
          reject(this.normalizeActionError(error));
        },
      });
    });
  }

  private async requestBluetoothPermissions(): Promise<boolean> {
    if (Platform.OS === "android") {
      try {
        const granted = await PermissionsAndroid.requestMultiple([
          PermissionsAndroid.PERMISSIONS.BLUETOOTH_SCAN,
          PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT,
        ]);

        const allGranted = Object.values(granted).every(
          (status) => status === PermissionsAndroid.RESULTS.GRANTED,
        );

        return allGranted;
      } catch (error) {
        console.error(error);
        return false;
      }
    }

    return true;
  }

  private async waitForBluetoothPoweredOn(): Promise<boolean> {
    return new Promise((resolve) => {
      const bleManager = this.getBleManagerForState();
      let isResolved = false;

      const resolveState = (isReady: boolean) => {
        if (isResolved) {
          return;
        }

        isResolved = true;
        subscription.remove();
        clearTimeout(timeoutId);
        resolve(isReady);
      };

      const handleBluetoothState = (state: State) => {
        if (state === State.PoweredOn) {
          resolveState(true);
          return;
        }

        if (state === State.PoweredOff || state === State.Unsupported) {
          resolveState(false);
          return;
        }

        if (state === State.Unauthorized) {
          resolveState(false);
        }
      };

      const subscription = bleManager.onStateChange(handleBluetoothState, true);

      const timeoutId = setTimeout(() => {
        resolveState(false);
      }, 10000);
    });
  }

  private clearDiscoverySubscription() {
    if (!this.discoverySubscription) {
      return;
    }

    this.discoverySubscription.unsubscribe();
    this.discoverySubscription = null;
  }

  private stopDiscoveryInternal({ preserveDmk }: { preserveDmk: boolean }) {
    this.discoveryRunId += 1;
    this.clearDiscoverySubscription();

    if (!preserveDmk && !this.currentSessionId) {
      this.resetDmk();
    }

    if (this.getSessionState().status === "discovering") {
      this.setSessionState("idle");
    }
  }

  private clearStateSubscription() {
    if (!this.stateSubscription) {
      return;
    }

    this.stateSubscription.unsubscribe();
    this.stateSubscription = null;
  }

  private monitorDeviceState(sessionId: DeviceSessionId): Subscription {
    const dmk = this.getDmk();

    return dmk.getDeviceSessionState({ sessionId }).subscribe({
      next: (state: any) => {
        if (state.deviceStatus === DeviceStatus.NOT_CONNECTED) {
          this.handleUnexpectedDisconnect();
          return;
        }
      },
      error: (error: Error) => {
        console.error(error);
        this.handleUnexpectedDisconnect(error);
      },
    });
  }

  /** Stops an active Ledger Bluetooth discovery scan. */
  public stopDiscovery() {
    this.stopDiscoveryInternal({ preserveDmk: false });
  }

  /** Returns the latest Ledger session state snapshot. */
  public getSessionState() {
    return this.sessionStateSubject.getValue();
  }

  /** Observes Ledger session state changes. */
  public observeSessionState(): Observable<LedgerSessionState> {
    return this.sessionStateSubject.asObservable();
  }

  /** Disconnects the current Ledger device and resets the session to idle. */
  public async disconnect() {
    this.isDisconnecting = true;
    this.clearStateSubscription();
    this.clearDiscoverySubscription();

    const sessionId = this.currentSessionId;
    const dmk = this.dmkInstance;

    this.currentSessionId = null;
    this.sessionDevice = null;

    try {
      if (sessionId && dmk) {
        await dmk.disconnect({ sessionId });
      }
    } catch (error) {
      console.error(error);
    } finally {
      this.speculosTargetUrl = null;
      this.resetDmk();
      this.setSessionState("idle");
      this.isDisconnecting = false;
    }
  }

  /** Starts Bluetooth discovery for nearby Ledger devices. */
  public async startDiscovery({
    onDevicesFound,
    onError,
  }: LedgerDiscoveryOptions = {}) {
    this.clearDiscoverySubscription();
    const runId = this.discoveryRunId + 1;
    this.discoveryRunId = runId;

    if (!this.currentSessionId) {
      this.resetDmk();
    }

    this.setSessionState("discovering");

    if (this.getSpeculosConfig()) {
      const dmk = this.getDmk();

      if (runId !== this.discoveryRunId) {
        return;
      }

      this.subscribeToDiscoveredDevices(dmk, runId, {
        onDevicesFound,
        onError,
      });
      return;
    }

    // Warm the DMK BLE transport early on iOS so the underlying manager can
    // finish its own initialization before discovery starts.
    if (Platform.OS === "ios") {
      this.getDmk();
    }

    const hasPermissions = await this.requestBluetoothPermissions();
    if (runId !== this.discoveryRunId) {
      return;
    }

    if (!hasPermissions) {
      this.setSessionState("error", {
        error: new Error("Bluetooth permissions not granted"),
      });
      throw new Error("Bluetooth permissions not granted");
    }

    const btReady = await this.waitForBluetoothPoweredOn();
    if (runId !== this.discoveryRunId) {
      return;
    }

    if (!btReady) {
      const bluetoothState = await this.getBleManagerForState()
        .state()
        .catch(() => null);
      const bluetoothErrorMessage =
        bluetoothState === State.Unauthorized
          ? "Bluetooth permissions not granted"
          : "Bluetooth is not available";

      this.setSessionState("error", {
        error: new Error(bluetoothErrorMessage),
      });
      throw new Error(bluetoothErrorMessage);
    }

    await this.wait(100);
    if (runId !== this.discoveryRunId) {
      return;
    }

    const dmk = this.getDmk();

    await this.wait();
    if (runId !== this.discoveryRunId) {
      return;
    }

    this.subscribeToDiscoveredDevices(dmk, runId, {
      onDevicesFound,
      onError,
    });
  }

  private subscribeToDiscoveredDevices(
    dmk: DeviceManagementKit,
    runId: number,
    { onDevicesFound, onError }: LedgerDiscoveryOptions,
  ) {
    this.discoverySubscription = dmk.listenToAvailableDevices({}).subscribe({
      next: (devices: DiscoveredDevice[]) => {
        if (runId !== this.discoveryRunId) {
          return;
        }

        if (devices.length === 0) {
          return;
        }

        onDevicesFound?.(devices);
      },
      error: (error: Error) => {
        if (runId !== this.discoveryRunId) {
          return;
        }

        const normalizedError = this.toError(error);

        this.setSessionState("error", { error: normalizedError });
        onError?.(normalizedError);
      },
    });
  }

  /** Connects to a discovered Ledger device and starts disconnect monitoring. */
  public async connect(device: DiscoveredDevice): Promise<ConnectedDevice> {
    this.stopDiscoveryInternal({ preserveDmk: true });
    this.clearStateSubscription();
    await this.disconnect();

    const dmk = this.getDmk();

    try {
      this.currentSessionId = await dmk.connect({ device });

      const connectedDevice = dmk.getConnectedDevice({
        sessionId: this.currentSessionId,
      });

      this.sessionDevice = connectedDevice;
      this.setSessionState("connected", { device: connectedDevice });
      this.stateSubscription = this.monitorDeviceState(this.currentSessionId);

      return connectedDevice;
    } catch (error) {
      const normalizedError = this.toError(error);

      this.currentSessionId = null;
      this.sessionDevice = null;
      this.resetDmk();
      this.setSessionState("error", { error: normalizedError });
      throw normalizedError;
    }
  }

  /** Opens an app, such as `Ethereum` or `Bitcoin`, on the connected Ledger. */
  public async openApp(
    appName: string,
    options: LedgerActionOptions = {},
  ): Promise<void> {
    const speculosChain = getSpeculosChainForApp(appName);

    if (speculosChain) {
      await this.ensureSpeculosChain(speculosChain);
    }

    if (!this.currentSessionId) {
      throw new Error("No Ledger device connected");
    }

    const dmk = this.getDmk();
    const { onStateChange } = options;
    const deviceAction = new OpenAppDeviceAction({
      input: { appName },
    });

    return new Promise<void>((resolve, reject) => {
      const { observable, cancel } = dmk.executeDeviceAction({
        sessionId: this.currentSessionId!,
        deviceAction,
      });

      const subscription = observable.subscribe({
        next: (state: any) => {
          if (state.status === DeviceActionStatus.Pending) {
            onStateChange?.({
              status: state.status,
              requiredUserInteraction:
                state.intermediateValue.requiredUserInteraction,
              step: state.intermediateValue.step,
            });
            return;
          }

          onStateChange?.({ status: state.status });

          if (state.status === DeviceActionStatus.Completed) {
            subscription.unsubscribe();
            resolve();
            return;
          }

          if (state.status === DeviceActionStatus.Error) {
            subscription.unsubscribe();
            reject(this.normalizeActionError(state.error));
            return;
          }

          if (state.status === DeviceActionStatus.Stopped) {
            subscription.unsubscribe();
            reject(new Error(`Opening ${appName} app was stopped`));
            return;
          }
        },
        error: (error: Error) => {
          subscription.unsubscribe();
          cancel();
          reject(this.normalizeActionError(error));
        },
      });
    });
  }

  /** Reads the default Bitcoin account extended public key from Ledger. */
  public async getBitcoinExtendedPublicKey(options: LedgerActionOptions = {}) {
    await this.ensureSpeculosChain("bitcoin");
    return this.bitcoinLedger.getExtendedPublicKey(options);
  }

  /** Reads the Bitcoin master fingerprint from Ledger as a hex string. */
  public async getBitcoinMasterFingerprint(options: LedgerActionOptions = {}) {
    await this.ensureSpeculosChain("bitcoin");
    return this.bitcoinLedger.getMasterFingerprint(options);
  }

  /** Reads the default Ethereum address from Ledger. */
  public async getEthereumAddress(options: LedgerActionOptions = {}) {
    await this.ensureSpeculosChain("ethereum");
    return this.ethereumLedger.getAddress(options);
  }

  /** Signs a Bitcoin message with the connected Ledger. */
  public async signBitcoinMessage(
    message: string,
    derivationPath: string,
    options: LedgerActionOptions = {},
  ) {
    await this.ensureSpeculosChain("bitcoin");
    return this.bitcoinLedger.signMessage(message, derivationPath, options);
  }

  /** Signs an Ethereum personal message with the connected Ledger. */
  public async signEthereumMessage(
    message: string | Uint8Array,
    options: LedgerActionOptions = {},
  ) {
    await this.ensureSpeculosChain("ethereum");
    return this.ethereumLedger.signMessage(message, options);
  }

  /** Signs a serialized Ethereum transaction with the connected Ledger. */
  public async signEthereumTransaction(
    transaction: string | Uint8Array,
    options: LedgerActionOptions = {},
  ) {
    await this.ensureSpeculosChain("ethereum");
    return this.ethereumLedger.signTransaction(transaction, options);
  }

  /** Signs a Bitcoin PSBT with the connected Ledger and wallet policy metadata. */
  public async signBitcoinTransaction(
    params: LedgerBitcoinTransactionParams,
    options: LedgerActionOptions = {},
  ) {
    await this.ensureSpeculosChain("bitcoin");
    return this.bitcoinLedger.signTransaction(params, options);
  }

  /** Stops discovery, disconnects, clears subscriptions, and destroys BLE resources. */
  public async cleanup() {
    this.stopDiscovery();
    this.clearStateSubscription();
    await this.disconnect();
    this.setSessionState("idle");
    this.resetDmk();
    this.destroyBleManagerForState();
  }
}

/** Singleton service for discovering, connecting, and signing with Ledger devices. */
export const ledgerService = new LedgerService();
