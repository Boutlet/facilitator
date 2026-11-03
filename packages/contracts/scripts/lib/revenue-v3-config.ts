import { type Address, getAddress, isAddress } from 'viem';

export type PaymentAsset = {
  symbol: string;
  address: Address;
  decimals: number;
  eip712Name: string;
  eip712Version: string;
  routerAddress: Address | null;
  routerVersion: 2;
  enabled: boolean;
  minPaymentAtomic: string;
  maxGas: string;
  maxFeePerGasWei: string;
  dailyGasBudgetWei: string;
};

export type StakeAsset = {
  symbol: string;
  address: Address;
  decimals: number;
  permit: boolean;
  enabled: boolean;
  eip712Name?: string;
  eip712Version?: string;
};

export type StakeBounds = {
  address: Address;
  minStakeAtomic: bigint;
  maxStakePerPositionAtomic: bigint;
};

export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000' as Address;

export function address(value: unknown, label: string, allowZero = false): Address {
  if (typeof value !== 'string' || !isAddress(value))
    throw new Error(`${label} must be an Ethereum address`);
  const result = getAddress(value);
  if (!allowZero && result === ZERO_ADDRESS) throw new Error(`${label} must be nonzero`);
  return result;
}

function jsonArray(name: string): Record<string, unknown>[] {
  const raw = process.env[name];
  if (!raw) throw new Error(`${name} is required`);
  const value: unknown = JSON.parse(raw);
  if (!Array.isArray(value) || value.length === 0)
    throw new Error(`${name} must be a nonempty array`);
  if (
    value.some(
      (entry) => typeof entry !== 'object' || entry === null || Array.isArray(entry),
    )
  )
    throw new Error(`${name} entries must be objects`);
  return value as Record<string, unknown>[];
}

function text(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0)
    throw new Error(`${label} must be a nonempty string`);
  return value;
}

function uintString(value: unknown, label: string, positive = false): string {
  if (
    typeof value !== 'string' ||
    !/^\d+$/.test(value) ||
    (positive && BigInt(value) === 0n)
  )
    throw new Error(
      `${label} must be ${positive ? 'a positive' : 'an unsigned'} integer string`,
    );
  return value;
}

function decimals(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 77)
    throw new Error(`${label} must be an integer from 0 to 77`);
  return value;
}

function uniqueAddresses<T extends { address: Address }>(
  values: T[],
  label: string,
): void {
  const seen = new Set<string>();
  for (const entry of values) {
    const key = entry.address.toLowerCase();
    if (seen.has(key))
      throw new Error(`${label} contains duplicate token ${entry.address}`);
    seen.add(key);
  }
}

export function paymentAssets(requireRouters: boolean): PaymentAsset[] {
  const values = jsonArray('GIWA_PAYMENT_ASSETS_JSON').map(
    (entry, index): PaymentAsset => {
      const label = `GIWA_PAYMENT_ASSETS_JSON[${index}]`;
      const routerAddress =
        entry.routerAddress == null || entry.routerAddress === ''
          ? null
          : address(entry.routerAddress, `${label}.routerAddress`, !requireRouters);
      if (requireRouters && (!routerAddress || routerAddress === ZERO_ADDRESS))
        throw new Error(`${label}.routerAddress is required for checks`);
      if (entry.routerVersion !== 2) throw new Error(`${label}.routerVersion must be 2`);
      if (typeof entry.enabled !== 'boolean')
        throw new Error(`${label}.enabled must be boolean`);
      return {
        symbol: text(entry.symbol, `${label}.symbol`),
        address: address(entry.address, `${label}.address`),
        decimals: decimals(entry.decimals, `${label}.decimals`),
        eip712Name: text(entry.eip712Name, `${label}.eip712Name`),
        eip712Version: text(entry.eip712Version, `${label}.eip712Version`),
        routerAddress,
        routerVersion: 2,
        enabled: entry.enabled,
        minPaymentAtomic: uintString(
          entry.minPaymentAtomic,
          `${label}.minPaymentAtomic`,
          true,
        ),
        maxGas: uintString(entry.maxGas, `${label}.maxGas`, true),
        maxFeePerGasWei: uintString(
          entry.maxFeePerGasWei,
          `${label}.maxFeePerGasWei`,
          true,
        ),
        dailyGasBudgetWei: uintString(
          entry.dailyGasBudgetWei,
          `${label}.dailyGasBudgetWei`,
          true,
        ),
      };
    },
  );
  if (values.length > 8)
    throw new Error('V3 supports at most eight lifetime payment assets');
  uniqueAddresses(values, 'GIWA_PAYMENT_ASSETS_JSON');
  return values;
}

export function stakeAssets(): StakeAsset[] {
  const values = jsonArray('GIWA_STAKE_ASSETS_JSON').map((entry, index): StakeAsset => {
    const label = `GIWA_STAKE_ASSETS_JSON[${index}]`;
    if (typeof entry.enabled !== 'boolean' || typeof entry.permit !== 'boolean')
      throw new Error(`${label}.enabled and .permit must be boolean`);
    const eip712Name =
      entry.eip712Name == null
        ? undefined
        : text(entry.eip712Name, `${label}.eip712Name`);
    const eip712Version =
      entry.eip712Version == null
        ? undefined
        : text(entry.eip712Version, `${label}.eip712Version`);
    if (entry.permit && (!eip712Name || !eip712Version))
      throw new Error(`${label} permit requires eip712Name and eip712Version`);
    return {
      symbol: text(entry.symbol, `${label}.symbol`),
      address: address(entry.address, `${label}.address`),
      decimals: decimals(entry.decimals, `${label}.decimals`),
      permit: entry.permit,
      enabled: entry.enabled,
      ...(eip712Name ? { eip712Name } : {}),
      ...(eip712Version ? { eip712Version } : {}),
    };
  });
  uniqueAddresses(values, 'GIWA_STAKE_ASSETS_JSON');
  return values;
}

export function stakeBounds(assets: StakeAsset[]): Map<string, StakeBounds> {
  const values = jsonArray('V3_STAKE_BOUNDS_JSON').map((entry, index): StakeBounds => {
    const label = `V3_STAKE_BOUNDS_JSON[${index}]`;
    const minStakeAtomic = BigInt(
      uintString(entry.minStakeAtomic, `${label}.minStakeAtomic`, true),
    );
    const maxStakePerPositionAtomic = BigInt(
      uintString(
        entry.maxStakePerPositionAtomic,
        `${label}.maxStakePerPositionAtomic`,
        true,
      ),
    );
    if (
      maxStakePerPositionAtomic < minStakeAtomic ||
      maxStakePerPositionAtomic > (1n << 128n) - 1n
    )
      throw new Error(`${label} stake bounds are invalid`);
    return {
      address: address(entry.address, `${label}.address`),
      minStakeAtomic,
      maxStakePerPositionAtomic,
    };
  });
  uniqueAddresses(values, 'V3_STAKE_BOUNDS_JSON');
  const byAddress = new Map(values.map((entry) => [entry.address.toLowerCase(), entry]));
  for (const asset of assets)
    if (!byAddress.has(asset.address.toLowerCase()))
      throw new Error(`missing stake bounds for ${asset.symbol} (${asset.address})`);
  if (byAddress.size !== assets.length)
    throw new Error('stake bounds include an asset absent from GIWA_STAKE_ASSETS_JSON');
  return byAddress;
}
