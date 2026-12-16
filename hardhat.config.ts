
import "@nomicfoundation/hardhat-chai-matchers"
import '@nomiclabs/hardhat-ethers'
import '@openzeppelin/hardhat-upgrades'
import '@typechain/hardhat'
import 'solidity-coverage'
import "hardhat-deploy";
import '@nomicfoundation/hardhat-foundry'
import '@layerzerolabs/toolbox-hardhat'
import { subtask } from "hardhat/config";
import { TASK_COMPILE_SOLIDITY_READ_FILE } from "hardhat/builtin-tasks/task-names";
import "./tasks/print_accounts";

/**
 * @type import('hardhat/config').HardhatUserConfig
 */

if (process.platform === "win32") {
  subtask(TASK_COMPILE_SOLIDITY_READ_FILE).setAction(
    async ({ absolutePath }: { absolutePath: string }, _hre, runSuper) => {
      let content: string = await runSuper({ absolutePath });
      const normalizedPath = (absolutePath ?? "").replace(/\\/g, "/");

      if (normalizedPath.includes("openzeppelin-upgradeable-v5")) {
        content = content.replace(
          /(["'])@openzeppelin\/contracts\//g,
          "$1@openzeppelin-v5/"
        );
      }

      return content;
    }
  );
}

const config = {
  solidity: {
    compilers: [
      {
        version: "0.8.30",
        settings: {
          optimizer: {
            enabled: true,
            runs: 200
          },

          outputSelection: {
            "*": {
              "*": ["abi", "devdoc", "userdoc", "metadata", "storageLayout", "evm.bytecode"],
              "": ["*"]
            }
          },
          evmVersion: "cancun"
        }
      },
      {
      version: "0.8.17",
      settings: {
        optimizer: {
          enabled: true,
          runs: 200
        },

        outputSelection: {
          "*": {
            "*": [
              "storageLayout"
            ]
          }
        }
      }
    },
    {
      version: "0.8.26",
      settings: {
        optimizer: {
          enabled: true,
          runs: 200
        },

        outputSelection: {
          "*": {
            "*": [
              "storageLayout"
            ]
          }
        }
      }
    },
    {
      version: "0.8.25",
      settings: {
        optimizer: {
          enabled: true,
          runs: 200
        },

        outputSelection: {
          "*": {
            "*": [
              "storageLayout"
            ]
          }
        }
      }
    }
    ]
  },

  mocha: {
    timeout: 900000
  },

  networks: {
    hardhat: {
      gasPrice: 25000000000,
      chainId: 1337,
      allowUnlimitedContractSize: true,
      accounts: {
        accountsBalance: '1000000000000000000000000',
        count: 20
      }
    },
  },
}

module.exports = config
