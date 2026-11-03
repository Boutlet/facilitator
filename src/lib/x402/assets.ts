import { type Address, isAddress, zeroAddress } from 'viem';

export type PaymentAssetV3 = {
  symbol: string;
  address: Address;
  decimals: number;
  eip712Name: string;
  eip712Version: string;
  routerAddress: Address;
  routerVersion: 2;
  enabled: boolean;
  minPaymentAtomic: bigint;
  maxGas: bigint;
  maxFeePerGasWei: bigint;
  dailyGasBudgetWei: bigint;
};

function address(value: unknown, field: string): Address {
  if (
    typeof value !== 'string' ||
    !isAddress(value) ||
    value.toLowerCase() === zeroAddress
  )
    throw new Error(`Invalid V3 ${field}`);
  return value.toLowerCase() as Address;
}
function positive(value: unknown, field: string): bigint {
  if (
    typeof value !== 'string' ||
    !/^[0-9]+$/.test(value) ||
    BigInt(value) <= 0n ||
    BigInt(value) >= 2n ** 256n
  )
    throw new Error(`V3 ${field} must be a positive uint256 decimal string`);
  return BigInt(value);
}

/** Configuration can further restrict admission; on-chain allowlists remain authoritative. */
export function parsePaymentAssetsV3(
  raw = process.env.GIWA_PAYMENT_ASSETS_JSON ?? '[]',
): PaymentAssetV3[] {
  const rows = JSON.parse(raw);
  if (!Array.isArray(rows) || rows.length > 8)
    throw new Error('V3 supports at most 8 lifetime payment assets');
  const assets = new Set<string>();
  const routers = new Set<string>();
  return rows.map((row) => {
    if (
      !row ||
      row.routerVersion !== 2 ||
      typeof row.enabled !== 'boolean' ||
      typeof row.symbol !== 'string' ||
      !row.symbol ||
      typeof row.eip712Name !== 'string' ||
      !row.eip712Name ||
      typeof row.eip712Version !== 'string' ||
      !row.eip712Version ||
      !Number.isInteger(row.decimals) ||
      row.decimals < 0 ||
      row.decimals > 77
    )
      throw new Error('Invalid V3 payment asset metadata');
    const token = address(row.address, 'token');
    const router = address(row.routerAddress, 'router');
    if (assets.has(token) || routers.has(router))
      throw new Error('Duplicate V3 asset/router');
    assets.add(token);
    routers.add(router);
    return {
      symbol: row.symbol,
      address: token,
      routerAddress: router,
      decimals: row.decimals,
      eip712Name: row.eip712Name,
      eip712Version: row.eip712Version,
      routerVersion: 2,
      enabled: row.enabled,
      minPaymentAtomic: positive(row.minPaymentAtomic, 'minPaymentAtomic'),
      maxGas: positive(row.maxGas, 'maxGas'),
      maxFeePerGasWei: positive(row.maxFeePerGasWei, 'maxFeePerGasWei'),
      dailyGasBudgetWei: positive(row.dailyGasBudgetWei, 'dailyGasBudgetWei'),
    };
  });
}

export function resolvePaymentAssetV3(
  asset: string,
  router: string,
): PaymentAssetV3 | undefined {
  return parsePaymentAssetsV3().find(
    (a) => a.address === asset.toLowerCase() && a.routerAddress === router.toLowerCase(),
  );
}

export function v3VaultAddress(): Address {
  return address(process.env.GIWA_CURATION_V3_VAULT_ADDRESS, 'vault');
}
