import { DeviceModelId } from "@ledgerhq/device-management-kit";
import { of } from "rxjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const transports: unknown[] = [];
  const loggers: unknown[] = [];
  const dmk = {
    close: vi.fn(),
    connect: vi.fn(),
    disconnect: vi.fn(),
    executeDeviceAction: vi.fn(),
    getConnectedDevice: vi.fn(),
    getDeviceSessionState: vi.fn(() => of({})),
    listenToAvailableDevices: vi.fn(),
  };
  const builder = {
    addTransport(transport: unknown) {
      transports.push(transport);
      return builder;
    },
    addLogger(logger: unknown) {
      loggers.push(logger);
      return builder;
    },
    build() {
      return dmk;
    },
  };
  const bleTransportFactory = { kind: "ble-transport" };
  const speculosTransportFactory = vi.fn(
    (_url?: string, _isE2E?: boolean, _model?: DeviceModelId, _options?: unknown) => ({
      kind: "speculos-transport",
    }),
  );
  const bleManagerOnStateChange = vi.fn();
  const bleManagerState = vi.fn();
  const bleManagerDestroy = vi.fn();
  const bleManagerCtor = vi.fn(function BleManager() {
    return {
      onStateChange: bleManagerOnStateChange,
      state: bleManagerState,
      destroy: bleManagerDestroy,
    };
  });
  const requestMultiple = vi.fn();

  return {
    bleManagerCtor,
    bleManagerDestroy,
    bleManagerOnStateChange,
    bleManagerState,
    bleTransportFactory,
    builder,
    dmk,
    loggers,
    requestMultiple,
    speculosTransportFactory,
    transports,
  };
});

vi.mock("@ledgerhq/device-management-kit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@ledgerhq/device-management-kit")>();

  return {
    ...actual,
    ConsoleLogger: vi.fn(function ConsoleLogger() {}),
    OpenAppDeviceAction: vi.fn(function OpenAppDeviceAction() {}),
    DeviceManagementKitBuilder: vi.fn(function DeviceManagementKitBuilder() {
      return mocks.builder;
    }),
  };
});

vi.mock("../../crypto", () => ({
  byteArrayToBase64String: vi.fn(),
  byteArrayToHexString: vi.fn(),
  generateRandomUint8Array: vi.fn(),
}));

vi.mock("@ledgerhq/device-transport-kit-react-native-ble", () => ({
  RNBleTransportFactory: mocks.bleTransportFactory,
}));

vi.mock("@ledgerhq/device-transport-kit-speculos", () => ({
  speculosTransportFactory: mocks.speculosTransportFactory,
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  PermissionsAndroid: {
    PERMISSIONS: {
      BLUETOOTH_SCAN: "android.permission.BLUETOOTH_SCAN",
      BLUETOOTH_CONNECT: "android.permission.BLUETOOTH_CONNECT",
    },
    RESULTS: { GRANTED: "granted" },
    requestMultiple: mocks.requestMultiple,
  },
}));

vi.mock("react-native-ble-plx", () => ({
  State: {
    PoweredOn: "PoweredOn",
    PoweredOff: "PoweredOff",
    Unsupported: "Unsupported",
    Unauthorized: "Unauthorized",
  },
  BleManager: mocks.bleManagerCtor,
}));

const SPECULOS_URL = "http://127.0.0.1:5050";
const discoveredDevices = [{ id: "SpeculosID", name: "Speculos" }] as any;

const ENV_KEYS = [
  "EXPO_PUBLIC_LEDGER_SPECULOS_URL",
  "EXPO_PUBLIC_LEDGER_SPECULOS_MODEL",
  "EXPO_PUBLIC_LEDGER_SPECULOS_BEARER_TOKEN",
] as const;

let ledgerService: typeof import("../ledger").ledgerService | null = null;

const loadLedgerService = async () => {
  vi.resetModules();
  const module = await import("../ledger");
  ledgerService = module.ledgerService;
  return ledgerService;
};

const runBleDiscovery = async (
  service: typeof import("../ledger").ledgerService,
  options: Parameters<typeof service.startDiscovery>[0] = {},
) => {
  await service.startDiscovery(options);
};

describe("ledgerService Speculos seam", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.transports.length = 0;
    mocks.loggers.length = 0;
    mocks.dmk.listenToAvailableDevices.mockReturnValue(of(discoveredDevices));
    mocks.dmk.close.mockReset();
    mocks.bleManagerOnStateChange.mockImplementation((callback: (state: string) => void) => {
      queueMicrotask(() => callback("PoweredOn"));
      return { remove: vi.fn() };
    });
    mocks.bleManagerState.mockResolvedValue("PoweredOn");
    mocks.requestMultiple.mockResolvedValue({
      "android.permission.BLUETOOTH_SCAN": "granted",
      "android.permission.BLUETOOTH_CONNECT": "granted",
    });
    for (const key of ENV_KEYS) {
      delete process.env[key];
    }
  });

  afterEach(async () => {
    for (const key of ENV_KEYS) {
      delete process.env[key];
    }
    await ledgerService?.cleanup();
    ledgerService = null;
  }, 15000);

  it("keeps using RNBleTransportFactory when Speculos is not configured", async () => {
    const service = await loadLedgerService();
    const onDevicesFound = vi.fn();

    await runBleDiscovery(service, { onDevicesFound });

    expect(mocks.transports).toEqual([mocks.bleTransportFactory]);
    expect(mocks.speculosTransportFactory).not.toHaveBeenCalled();
    expect(mocks.bleManagerCtor).toHaveBeenCalled();
    expect(mocks.bleManagerOnStateChange).toHaveBeenCalled();
    expect(onDevicesFound).toHaveBeenCalledWith(discoveredDevices);
    expect(service.getSessionState().status).toBe("discovering");
  }, 15000);

  it("switches to speculosTransportFactory and skips Bluetooth checks when configured", async () => {
    const service = await loadLedgerService();
    const onDevicesFound = vi.fn();

    service.configureSpeculos({ url: SPECULOS_URL });
    await service.startDiscovery({ onDevicesFound });

    expect(mocks.speculosTransportFactory).toHaveBeenCalledWith(
      SPECULOS_URL,
      false,
      DeviceModelId.STAX,
      undefined,
    );
    expect(mocks.transports).toEqual([{ kind: "speculos-transport" }]);
    expect(mocks.requestMultiple).not.toHaveBeenCalled();
    expect(mocks.bleManagerCtor).not.toHaveBeenCalled();
    expect(mocks.bleManagerOnStateChange).not.toHaveBeenCalled();
    expect(onDevicesFound).toHaveBeenCalledWith(discoveredDevices);
    expect(service.getSessionState().status).toBe("discovering");
  }, 15000);

  it("resets the DMK instance when configureSpeculos changes transport", async () => {
    const service = await loadLedgerService();

    service.configureSpeculos({ url: SPECULOS_URL });
    await service.startDiscovery();

    expect(mocks.dmk.listenToAvailableDevices).toHaveBeenCalledTimes(1);

    service.configureSpeculos({ url: SPECULOS_URL, model: DeviceModelId.FLEX });
    await service.startDiscovery();

    expect(mocks.dmk.close).toHaveBeenCalled();
    expect(mocks.speculosTransportFactory).toHaveBeenLastCalledWith(
      SPECULOS_URL,
      false,
      DeviceModelId.FLEX,
      undefined,
    );
    expect(mocks.transports).toHaveLength(2);
  }, 15000);

  it("auto-activates from EXPO_PUBLIC_LEDGER_SPECULOS_URL and restores BLE with configureSpeculos(null)", async () => {
    process.env.EXPO_PUBLIC_LEDGER_SPECULOS_URL = SPECULOS_URL;
    process.env.EXPO_PUBLIC_LEDGER_SPECULOS_MODEL = "flex";
    process.env.EXPO_PUBLIC_LEDGER_SPECULOS_BEARER_TOKEN = "test-token";
    const service = await loadLedgerService();
    const onDevicesFound = vi.fn();

    await service.startDiscovery({ onDevicesFound });

    expect(mocks.speculosTransportFactory).toHaveBeenCalledWith(
      SPECULOS_URL,
      false,
      DeviceModelId.FLEX,
      { bearerToken: "test-token" },
    );
    expect(mocks.bleManagerCtor).not.toHaveBeenCalled();
    expect(onDevicesFound).toHaveBeenCalledWith(discoveredDevices);

    service.configureSpeculos(null);
    mocks.transports.length = 0;
    await runBleDiscovery(service);

    expect(mocks.transports).toEqual([mocks.bleTransportFactory]);
    expect(mocks.bleManagerCtor).toHaveBeenCalled();
    expect(mocks.speculosTransportFactory).toHaveBeenCalledTimes(1);
  }, 15000);
});
