import { resolve } from 'node:path';

import hardhatToolboxViemPlugin from '@nomicfoundation/hardhat-toolbox-viem';
import { config as dotenvConfig } from 'dotenv';
import { configVariable, defineConfig } from 'hardhat/config';

dotenvConfig({ path: resolve(import.meta.dirname, '../../.env') });

const giwaChainId = Number(process.env.GIWA_CHAIN_ID ?? '91342');
const giwaChainType = process.env.GIWA_CHAIN_TYPE === 'l1' ? 'l1' : 'op';

const circleCompiler = {
  version: '0.6.12',
  settings: {
    optimizer: {
      enabled: true,
      runs: 10_000_000,
    },
  },
} as const;

const solidityCompilers = [
  circleCompiler,
  {
    version: '0.8.28',
    settings: {
      optimizer: { enabled: true, runs: 200 },
      outputSelection: { '*': { '*': ['storageLayout'] } },
    },
  },
] as const;

export default defineConfig({
  plugins: [hardhatToolboxViemPlugin],
  solidity: {
    profiles: {
      default: {
        compilers: [...solidityCompilers],
        overrides: {
          'contracts/FiatTokenV2_2.flattened.sol': circleCompiler,
          'contracts/FiatTokenProxy.flattened.sol': circleCompiler,
        },
      },
      production: {
        compilers: [
          circleCompiler,
          {
            version: '0.8.28',
            settings: {
              outputSelection: { '*': { '*': ['storageLayout'] } },
              optimizer: {
                enabled: true,
                runs: 200,
              },
            },
          },
        ],
        overrides: {
          'contracts/FiatTokenV2_2.flattened.sol': circleCompiler,
          'contracts/FiatTokenProxy.flattened.sol': circleCompiler,
        },
      },
    },
  },
  networks: {
    localhost: {
      type: 'http',
      chainType: 'op',
      url: process.env.BOUT_LOCAL_RPC_URL ?? 'http://127.0.0.1:8545',
    },
    hardhatMainnet: {
      type: 'edr-simulated',
      chainType: 'l1',
    },
    hardhatGiwaTest: {
      type: 'edr-simulated',
      chainType: 'l1',
      chainId: 91342,
    },
    hardhatOp: {
      type: 'edr-simulated',
      chainType: 'op',
    },
    giwaSepolia: {
      type: 'http',
      chainType: giwaChainType,
      url: configVariable('GIWA_RPC_URL'),
      chainId: giwaChainId,
      accounts: [configVariable('GIWA_DEPLOYER_PRIVATE_KEY')],
    },
  },

  chainDescriptors: {
    91342: {
      name: 'GIWA Sepolia',
      blockExplorers: {
        blockscout: {
          name: 'GIWA Sepolia Explorer',
          url: 'https://sepolia-explorer.giwa.io',
          apiUrl: 'https://sepolia-explorer.giwa.io/api',
        },
      },
    },
  },
});
