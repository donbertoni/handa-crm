export const importedArtistEvent = 'spreadsheet_public_artist';

export const backfillImportedArtists = `
  INSERT INTO activity (lead, author, body, at, event)
  SELECT l.id, a.author, l.artist, a.at, '${importedArtistEvent}'
  FROM leads l JOIN activity a ON a.id = (
    SELECT MIN(legacy.id) FROM activity legacy
    WHERE legacy.lead = l.id AND legacy.at = l.created AND legacy.event IS NULL
      AND legacy.body = 'Artista importado de ' || l.source || '.'
  )
  WHERE l.is_demo = 0 AND l.source IN ('50 Targets Brasil', '50 Targets Emergentes Brasil')
    AND l.name = l.artist AND TRIM(l.artist) <> ''
    AND NOT EXISTS (SELECT 1 FROM activity recorded WHERE recorded.lead = l.id AND recorded.event = '${importedArtistEvent}')
`;
