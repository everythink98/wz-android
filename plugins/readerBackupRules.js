// Expo SQLite stores this database in files/SQLite, not Android's databases/.
// The explicit file list also excludes device-bound preferences of new native modules.
const readerRules = `    <include domain="file" path="SQLite/reader-data.db" />
    <include domain="file" path="SQLite/reader-data.db-wal" />
    <include domain="file" path="SQLite/reader-data.db-shm" />`;

module.exports = [
  {
    attribute: 'android:fullBackupContent',
    resource: 'reader_backup_rules',
    xml: `<?xml version="1.0" encoding="utf-8"?>
<full-backup-content>
${readerRules}
</full-backup-content>
`
  },
  {
    attribute: 'android:dataExtractionRules',
    resource: 'reader_data_extraction_rules',
    xml: `<?xml version="1.0" encoding="utf-8"?>
<data-extraction-rules>
  <cloud-backup>
${readerRules}
  </cloud-backup>
  <device-transfer>
${readerRules}
  </device-transfer>
</data-extraction-rules>
`
  }
];
