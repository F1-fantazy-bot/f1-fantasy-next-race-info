// Fetch data from the F1 APIs and generate JSON output

require('dotenv').config();
const { fetchAllF1Data } = require('./src/f1DataService');
const { uploadJsonToBlob } = require('./src/azureBlobStorageService');
const {
  sendTelegramMessage,
  sendTelegramErrorMessage,
} = require('./src/telegramService');

async function main() {
  let failureMessage = 'Failed to prepare next-race data';
  try {
    const outputData = await fetchAllF1Data();
    if (outputData.skipReason) {
      console.log(outputData.skipReason);
      return 0;
    }
    const jsonString = JSON.stringify(outputData, null, 2);

    const blobName = 'next-race-info.json';
    failureMessage = 'Failed to upload race data to Azure Blob Storage';
    await uploadJsonToBlob(jsonString, blobName);

    failureMessage = 'Failed to notify Telegram of the race data upload';
    await sendTelegramMessage(
      `✅ Successfully uploaded race data to Azure Blob Storage as ${blobName}.`,
    );

    console.log(jsonString); // Log JSON to console
    console.log(`Race data uploaded to Azure Blob Storage as ${blobName}`);
    return 0;
  } catch (error) {
    await sendTelegramErrorMessage(
      `❌ ${failureMessage}. Error: ${error.message}`,
    );
    console.error('Application error:', error);
    return 1;
  }
}

if (require.main === module) {
  main().then((exitCode) => {
    process.exitCode = exitCode;
  });
}

module.exports = { main };
