# F1 Next Race Info

A Node.js application that fetches Formula 1 race information from multiple APIs, processes it, and outputs detailed race data in JSON format. The application runs in a Docker container and provides information about the next F1 race, including session times, weekend format, and historical race results.

## Features

- Fetches next race details (circuit info, session times, location)
- Retrieves the circuit image URL from Wikipedia
- Determines weekend format (regular/sprint)
- Collects historical race data (winners, pole positions, podium finishers, safety car deployments, red flags, and overtakes) for the last decade
- Integrates overtake data from external Google Sheets source
- Generates track history in English and Hebrew using Azure OpenAI (stored as a list of `{lang, text}` objects)
- Outputs structured JSON data to Azure Blob Storage
- Logs the JSON output to the console
- Runs in a containerized environment

## Prerequisites

- Docker installed on your system
- Internet connection to access the F1 APIs
- An Azure Storage account and container

## Installation & Usage

1. Clone the repository:

```bash
git clone <repository-url>
cd f1-fantasy-next-race-info
```

2. Install dependencies:

```bash
npm install
```

3. Set up environment variables:

- Copy `.env.example` to `.env` and fill in your Azure Storage connection string and container name.

4. Build the Docker image:

```bash
docker build -t f1-fantasy-next-race-info .
```

5. Run the application:

```bash
docker run --rm --env-file .env f1-fantasy-next-race-info
```

The application will:

- Fetch data from all required APIs
- Process and combine the data
- Upload the output as `next-race-info.json` to your Azure Blob Storage container
- Print the formatted JSON to the console

The AI model is pinned to `gpt-6.1-sol` in `src/azureOpenAiService.js`; it has no environment or ARM parameter override.

## Deploy to Azure Container Instances (ARM)

Use the ARM template in [`infra/aci/azuredeploy.json`](infra/aci/azuredeploy.json) to deploy this container as a one-shot workload in ACI.

Note: this app is not an HTTP server, so the template does not expose public ports.

### 1. Build and push the container image to ACR

```bash
az acr login --name <acr-name>
docker build -t <acr-login-server>/f1-fantasy-next-race-info:latest .
docker push <acr-login-server>/f1-fantasy-next-race-info:latest
```

### 2. Create (or reuse) a resource group

```bash
az group create --name <resource-group> --location <location>
```

### 3. Configure Key Vault for template secret references

Enable Key Vault for ARM template deployments:

```bash
az keyvault update \
  --name <keyvault-name> \
  --resource-group <keyvault-resource-group> \
  --enabled-for-template-deployment true
```

Grant the deployment identity `get` access to Key Vault secrets (for example via `Key Vault Secrets User` role on the vault scope).

### 4. Prepare template parameters

Update `infra/aci/azuredeploy.parameters.json` with your non-secret values plus Key Vault secret references.

Edit:

- `containerGroupName`
- `location`
- `containerImage`
- `acrServer`
- `acrUsername`
- `azureStorageContainerName`
- `acrPassword.reference`
- `azureStorageConnectionString.reference`
- `telegramBotToken.reference`
- `azureOpenAiApiKey.reference`
- `azureOpenAiEndpoint.reference`

### 5. Deploy the ARM template

```bash
az deployment group create \
  --resource-group <resource-group> \
  --template-file infra/aci/azuredeploy.json \
  --parameters @infra/aci/azuredeploy.parameters.json
```

### 6. Check run status and logs

```bash
az container show \
  --resource-group <resource-group> \
  --name <container-group-name> \
  --query "containers[0].instanceView.currentState"

az container logs \
  --resource-group <resource-group> \
  --name <container-group-name>
```

If `restartPolicy` is `OnFailure`, the container will stop after a successful run. To run it again:

```bash
az container restart \
  --resource-group <resource-group> \
  --name <container-group-name>
```

The scheduler checks `jolpica/calendar.json` every Tuesday at 00:00 UTC.
It starts the container from seven days before the opener until the finale
starts, provided the next race has a start time. Missing times for later
rounds are allowed. A missing boundary time uses midnight UTC on that date
for the season window. A valid calendar for another year skips the run until
the shared calendar rolls over. Invalid or unreadable data triggers the
existing failure notifications.

Routine incremental deployments reuse the scheduler's existing Storage Blob
Data Reader grant. For a new or recreated identity, use an account with role
assignment permission and append `grantCalendarReader=true` to the ARM
deployment's `--parameters` arguments. Allow the container grant to propagate
before testing the calendar read. The separate Monday refresh runs year-round.

## Azure Blob Storage Integration

- The output JSON is uploaded to Azure Blob Storage using the [`src/azureBlobStorageService.js`](src/azureBlobStorageService.js:1) module.
- The same JSON is also logged to the console for inspection or debugging.
- Required environment variables:
  - `AZURE_STORAGE_CONNECTION_STRING`
  - `AZURE_STORAGE_CONTAINER_NAME`
- See `.env.example` for the format.

## Telegram Log Channel Integration

- The app sends upload success/failure notifications to a Telegram log channel using a bot.
- Required environment variable:
  - `TELEGRAM_BOT_TOKEN` (add to your `.env` file)
- The log channel chat ID is hardcoded in [`src/telegramService.js`](src/telegramService.js).
- All messages sent to this log channel are automatically prefixed with `NEXT_RACE_INFO: `.
- If you use the Telegram service to send messages to other chat IDs, the prefix will not be added.
- The Telegram integration uses the [`node-telegram-bot-api`](https://www.npmjs.com/package/node-telegram-bot-api) package.

## Overtake Data Integration

The application integrates overtake statistics from an external Google Sheets data source to enhance historical race analysis.

### How It Works

1. **Race Name Mapping**: The [`src/raceNameMapping.js`](src/raceNameMapping.js) module provides a static mapping between race names from the Jolpi.ca API (e.g., "Italian Grand Prix") and the corresponding names in the Google Sheet (e.g., "Italy").

2. **Data Fetching**: The [`fetchOvertakeData()`](src/f1DataService.js) function fetches overtake data directly from the Google Sheet in CSV format and parses it to find matching year and race combinations.

3. **Integration**: Overtake counts are automatically included in the historical race statistics alongside existing data (winners, constructors, safety cars, red flags, etc.).

### Supported Race Mappings

The mapping includes 30+ races covering:

- **European Races**: Italian GP → Italy, British GP → Great Britain, Spanish GP → Spain, etc.
- **Americas**: United States GP → USA, Brazilian GP → Brazil, Canadian GP → Canada, etc.
- **Asia-Pacific**: Japanese GP → Japan, Australian GP → Australia, Singapore GP → Singapore, etc.
- **Special Cases**: Styrian GP → Austria, Emilia Romagna GP → Emilia-Romagna, etc.

### Error Handling

- Graceful handling when overtake data is unavailable for specific races/years
- Robust CSV parsing with proper handling of quoted fields
- Network error resilience with warning logs for debugging

## Enrichment data sources

The enrichment job selects the earliest upcoming UTC race in the cached
calendar and looks up its circuit in the ten yearly results blobs. A valid
season with no matching circuit contributes no row. Once the final race has
started and the validated calendar has no upcoming races, the job logs the
skip to the console and exits successfully without uploading or sending
Telegram messages. The next UTC day, the skip log reports the season complete.
An unavailable or invalid calendar or a missing start time for the next race
fails the run and sends a Telegram error. Skips and failures preserve the
existing `next-race-info.json`.

Wikimedia provides the circuit image, OpenF1 provides race interruption
statistics, the overtake spreadsheet provides overtake counts, and Azure OpenAI
provides track history.

## Jolpica cache refresh

The dedicated refresh container uses the next-race info image with the command
`node src/refreshJolpica.js`. It writes the full UTC-year calendar to
`jolpica/calendar.json` and historical race results to
`jolpica/results/<season>.json` in the `f1-fantasy-scraper-json` container of the `f1fantazybot9eca`
storage account. It runs Monday at
12:00 UTC, fills missing seasons from the previous ten years, and refreshes the
latest completed season. The calendar is published before the results. Failed
datasets retain their last published blobs and are listed together in one
Telegram alert. Calendar age alone does not invalidate a blob during an outage.
The refresh also caches any published next-year schedule at
`jolpica/calendar/<year>.json` and preloads the current year's results once the
final race day has passed and results cover every scheduled round. If the
shared calendar still holds December's schedule at rollover, the next-race
job reads the preloaded calendar for the new year.

1. Publish the next-race info image. Run the **Deploy Jolpica refresh** workflow,
   or run `npm run deploy:jolpica-aci` and `npm run deploy:jolpica-scheduler` in that
   order. The deployment identity needs permission to assign the scheduler's ACI
   role. Initial ACI creation may start the refresh.
2. For a manual refresh, use **Run Trigger → Every_Monday** on
   `f1-fantasy-jolpica-refresh-scheduler`, or start
   `f1-fantasy-jolpica-refresh-aci` after the current run exits. Check the ACI exit
   code and verify that the current-year calendar and all ten result blobs are
   readable. Repeat a manual run after a midweek schedule change if needed.

## Application Flow

```mermaid
graph TD
    A[Start] --> B[Read the cached season calendar]
    B --> C[Select the next scheduled race]
    B -- Calendar error --> G2
    C -- No more races this season --> J[Log skip and exit successfully]
    C -- Missing start time --> G2
    C --> D[Read cached historical results and enrich]
    D --> E[Combine Data]
    E --> F[Upload to Azure Blob]
    F --> G1[Send Success Notification]
    F -- Error --> G2[Send Failure Notification]
    G1 --> H[Log to Console]
    G2 --> H
    H --> I[End]

    subgraph Telegram Notifications
        G1
        G2
    end

    subgraph Data Processing
        B
        C
        D
        E
    end

    subgraph Storage & Output
        F
        H
    end
```

## Output Format

The application generates a JSON file with the following structure (uploaded as `next-race-info.json`):

```json
{
  "circuitId": "catalunya",
  "raceName": "Spanish Grand Prix",
  "round": 9,
  "season": 2025,
  "circuitName": "Circuit de Barcelona-Catalunya",
  "circuitImageUrl": "https://upload.wikimedia.org/wikipedia/commons/6/65/Circuit_de_Barcelona-Catalunya_layout.svg",
  "location": {
    "lat": "41.57",
    "long": "2.26111",
    "locality": "Montmeló",
    "country": "Spain"
  },
  "sessions": {
    "firstPractice": "2025-05-30T11:30:00Z",
    "secondPractice": "2025-05-30T15:00:00Z",
    "thirdPractice": "2025-05-31T10:30:00Z",
    "qualifying": "2025-05-31T14:00:00Z",
    "race": "2025-06-01T13:00:00Z"
  },
  "weekendFormat": "regular",
  "historicalRaceStats": [
    {
      "season": 2024,
      "winner": "Max Verstappen",
      "constructor": "Red Bull",
      "polePosition": "Lando Norris",
      "poleConstructor": "McLaren",
      "secondPlaceDriver": "Lando Norris",
      "secondPlaceConstructor": "McLaren",
      "thirdPlaceDriver": "Lewis Hamilton",
      "thirdPlaceConstructor": "Mercedes",
      "carsFinished": 20,
      "safetyCars": 0,
      "redFlags": 0,
      "overtakes": 55
    },
    {
      "season": 2023,
      "winner": "Max Verstappen",
      "constructor": "Red Bull",
      "polePosition": "Max Verstappen",
      "poleConstructor": "Red Bull",
      "secondPlaceDriver": "Lewis Hamilton",
      "secondPlaceConstructor": "Mercedes",
      "thirdPlaceDriver": "George Russell",
      "thirdPlaceConstructor": "Mercedes",
      "carsFinished": 20,
      "safetyCars": 0,
      "redFlags": 0,
      "overtakes": 65
    },
    {
      "season": 2022,
      "winner": "Max Verstappen",
      "constructor": "Red Bull",
      "polePosition": "Charles Leclerc",
      "poleConstructor": "Ferrari",
      "secondPlaceDriver": "Sergio Pérez",
      "secondPlaceConstructor": "Red Bull",
      "thirdPlaceDriver": "George Russell",
      "thirdPlaceConstructor": "Mercedes",
      "carsFinished": 18,
      "overtakes": 48
    },
    {
      "season": 2021,
      "winner": "Lewis Hamilton",
      "constructor": "Mercedes",
      "polePosition": "Lewis Hamilton",
      "poleConstructor": "Mercedes",
      "secondPlaceDriver": "Max Verstappen",
      "secondPlaceConstructor": "Red Bull",
      "thirdPlaceDriver": "Valtteri Bottas",
      "thirdPlaceConstructor": "Mercedes",
      "carsFinished": 19,
      "overtakes": 51
    },
    {
      "season": 2020,
      "winner": "Lewis Hamilton",
      "constructor": "Mercedes",
      "polePosition": "Lewis Hamilton",
      "poleConstructor": "Mercedes",
      "secondPlaceDriver": "Max Verstappen",
      "secondPlaceConstructor": "Red Bull",
      "thirdPlaceDriver": "Valtteri Bottas",
      "thirdPlaceConstructor": "Mercedes",
      "carsFinished": 19,
      "overtakes": 32
    },
    {
      "season": 2019,
      "winner": "Lewis Hamilton",
      "constructor": "Mercedes",
      "polePosition": "Valtteri Bottas",
      "poleConstructor": "Mercedes",
      "secondPlaceDriver": "Valtteri Bottas",
      "secondPlaceConstructor": "Mercedes",
      "thirdPlaceDriver": "Max Verstappen",
      "thirdPlaceConstructor": "Red Bull",
      "carsFinished": 18,
      "overtakes": 26
    },
    {
      "season": 2018,
      "winner": "Lewis Hamilton",
      "constructor": "Mercedes",
      "polePosition": "Lewis Hamilton",
      "poleConstructor": "Mercedes",
      "secondPlaceDriver": "Valtteri Bottas",
      "secondPlaceConstructor": "Mercedes",
      "thirdPlaceDriver": "Max Verstappen",
      "thirdPlaceConstructor": "Red Bull",
      "carsFinished": 14,
      "overtakes": 13
    },
    {
      "season": 2017,
      "winner": "Lewis Hamilton",
      "constructor": "Mercedes",
      "polePosition": "Lewis Hamilton",
      "poleConstructor": "Mercedes",
      "secondPlaceDriver": "Sebastian Vettel",
      "secondPlaceConstructor": "Ferrari",
      "thirdPlaceDriver": "Daniel Ricciardo",
      "thirdPlaceConstructor": "Red Bull",
      "carsFinished": 16,
      "overtakes": 20
    },
    {
      "season": 2016,
      "winner": "Max Verstappen",
      "constructor": "Red Bull",
      "polePosition": "Lewis Hamilton",
      "poleConstructor": "Mercedes",
      "secondPlaceDriver": "Kimi Räikkönen",
      "secondPlaceConstructor": "Ferrari",
      "thirdPlaceDriver": "Sebastian Vettel",
      "thirdPlaceConstructor": "Ferrari",
      "carsFinished": 17,
      "overtakes": 54
    },
    {
      "season": 2015,
      "winner": "Nico Rosberg",
      "constructor": "Mercedes",
      "polePosition": "Nico Rosberg",
      "poleConstructor": "Mercedes",
      "secondPlaceDriver": "Lewis Hamilton",
      "secondPlaceConstructor": "Mercedes",
      "thirdPlaceDriver": "Sebastian Vettel",
      "thirdPlaceConstructor": "Ferrari",
      "carsFinished": 18,
      "overtakes": 30
    }
  ],
  "trackHistory": [
    {
      "lang": "en",
      "text": "The Circuit de Barcelona-Catalunya, located in Montmeló, Spain, has been a cornerstone of Formula 1 since its inauguration in September 1991, hosting its first Spanish Grand Prix"
    },
    {
      "lang": "he",
      "text": "מסלול דה ברצלונה-קטלוניה ממוקם במונמלו שבספרד ומארח את הגרנד פרי הספרדי מאז 1991. המסלול ידוע באופ"
    }
  ]
}
```

Note: The `sessions` object only includes sessions that are scheduled for the race weekend. Sessions that don't exist for a particular weekend format are omitted from the output rather than showing as null.

## Historical Race Data Fields

The `historicalRaceStats` array includes comprehensive race data for each year over the last decade:

### Core Race Results

- `season`: The year of the race
- `winner`: Full name of the race winner
- `constructor`: Constructor/team of the winning driver
- `carsFinished`: Number of cars that finished the race (including those that completed but weren't on the lead lap)

### Qualifying and Podium Results

- `polePosition`: Full name of the driver who started from pole position (grid position 1)
- `poleConstructor`: Constructor/team of the pole position driver
- `secondPlaceDriver`: Full name of the driver who finished 2nd in the race
- `secondPlaceConstructor`: Constructor/team of the 2nd place driver
- `thirdPlaceDriver`: Full name of the driver who finished 3rd in the race
- `thirdPlaceConstructor`: Constructor/team of the 3rd place driver

### Race Interruptions and Statistics

- `safetyCars`: Number of safety car deployments (including virtual safety cars) during the race
- `redFlags`: Number of red flag periods during the race
- `overtakes`: Total number of overtakes during the race (from external Google Sheets data)

Note: Some fields may be `null` if data is not available for specific races/years.

## Project Structure

- `index.js` - Main application logic
- `src/azureBlobStorageService.js` - Azure Blob Storage upload logic
- `src/f1DataService.js` - F1 data fetching and processing
  - Includes `fetchRaceInterruptionData` for safety car and red flag statistics
  - Includes `fetchOvertakeData` for overtake statistics from Google Sheets
- `src/raceNameMapping.js` - Race name mapping between Jolpi.ca and Google Sheets format
- `package.json` - Project configuration
- `Dockerfile` - Container configuration
- `.dockerignore` - Docker build exclusions
- `.env.example` - Example environment variable file

## Error Handling

The application includes basic error handling for:

- Failed API requests
- Missing or invalid data in API responses
- Azure Blob Storage upload errors

If an error occurs, the application will:

1. Log the error to the console
2. Exit with status code 1

## Development

To modify the application:

1. Update the source code in `index.js` or `src/azureBlobStorageService.js`
2. Rebuild the Docker image:

```bash
docker build -t f1-fantasy-next-race-info .
```

3. Run the container to test your changes:

```bash
docker run --rm --env-file .env f1-fantasy-next-race-info
```

## License

ISC

## Contributing

Feel free to submit issues and enhancement requests!
