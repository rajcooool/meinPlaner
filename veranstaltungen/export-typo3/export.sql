-- ============================================================
-- export.sql  TYPO3 Events als JSON exportieren
-- Verwendung: ./run.sh (siehe README)
-- ============================================================

-- JSON_ARRAYAGG ist sonst auf 1 MB begrenzt und schneidet stillschweigend ab
SET SESSION group_concat_max_len = 16777216;

SET @today = UNIX_TIMESTAMP(DATE(UTC_TIMESTAMP()));

SELECT JSON_OBJECT(
		'events',
		COALESCE(
			JSON_ARRAYAGG(e_data.event_json ORDER BY e_data.datefrom),
			JSON_ARRAY()
			)
		) AS ''
FROM (
		SELECT
		e.datefrom,
		JSON_OBJECT(
			'title',       COALESCE(e.headline, ''),
			'description', REPLACE(REPLACE(COALESCE(e.text, ''), '\n', ' '), '\r', ''),
			'organizer',   COALESCE(o.title, ''),
			'location', COALESCE(
				NULLIF(TRIM(l.title), ''),
				NULLIF(
					TRIM(
						SUBSTRING_INDEX(
							COALESCE(e.event_location, ''),
							',',
							1
							)
					    ),
					''
				      ),
				''
				),

			'room', COALESCE(
				NULLIF(
					TRIM(
						SUBSTRING(
							COALESCE(e.event_location, ''),
							LENGTH(
								SUBSTRING_INDEX(
									COALESCE(e.event_location, ''),
									',',
									1
									)
							      ) + 2
							)
					    ),
					''
				      ),
				''
				),
			'images',      (
					SELECT COALESCE(
						JSON_ARRAYAGG(
							JSON_OBJECT(
								'url', CASE
								WHEN f.identifier LIKE '/mediamanager_musikschule%'
								THEN CONCAT('https://www.musikschule-chemnitz.de/fileadmin', f.identifier)
								ELSE CONCAT('https://www.stadtbibliothek-chemnitz.de/fileadmin', f.identifier)
								END,
								'copyright', COALESCE(TRIM(r2.tx_template_copyright), '')
								)
							ORDER BY r2.sorting_foreign
							),
						JSON_ARRAY()
						)
					FROM sys_file_reference r2
					JOIN sys_file f ON f.uid = r2.uid_local
					WHERE r2.uid_foreign = e.uid
					AND r2.tablenames  = 'tx_ccevents_domain_model_event'
					AND r2.fieldname   = 'media'
					AND r2.deleted     = 0
			),
			'dates',       JSON_ARRAY(
					JSON_OBJECT(
						'date_from', IF(e.datefrom > 0,
							DATE_FORMAT(FROM_UNIXTIME(e.datefrom), '%Y-%m-%d'), ''),
						'date_to',   IF(e.dateto   > 0,
							DATE_FORMAT(FROM_UNIXTIME(e.dateto),   '%Y-%m-%d'), ''),
						'time_from', IF(CAST(e.timefrom AS UNSIGNED) > 0,
							TIME_FORMAT(SEC_TO_TIME(CAST(e.timefrom AS UNSIGNED)), '%H:%i'), ''),
						'time_to',   IF(CAST(e.timeto   AS UNSIGNED) > 0,
							TIME_FORMAT(SEC_TO_TIME(CAST(e.timeto   AS UNSIGNED)), '%H:%i'), '')
						)
					),
			'ticket_url',  IF(TRIM(e.form) != '',
					TRIM(e.form),
					IF(TRIM(e.event_register_mail) != '',
						CONCAT('mailto:', TRIM(e.event_register_mail)),
						'')),
			'ticket_phone', COALESCE(TRIM(o.phone), ''),
			'event_url',    IF(e.slug IS NOT NULL AND TRIM(e.slug) != '',
					CASE WHEN e.pid IN (250)
					THEN CONCAT('https://www.musikschule-chemnitz.de/veranstaltungen/event',
						TRIM(e.slug))
					ELSE CONCAT('https://www.stadtbibliothek-chemnitz.de/aktuelles/eventdetails',
						TRIM(e.slug))
					END,
					'')
			) AS event_json
			FROM tx_ccevents_domain_model_event e
			LEFT JOIN tx_ccevents_domain_model_location l
			ON l.uid = e.location AND l.deleted = 0 AND l.hidden = 0
			LEFT JOIN tx_ccevents_domain_model_organizer o
			ON o.uid = e.organizer AND o.deleted = 0 AND o.hidden = 0
			WHERE e.deleted = 0
	AND e.hidden  = 0
	AND e.pid IN (4, 17, 250)
AND (e.dateto >= @today OR (e.dateto = 0 AND e.datefrom >= @today))
	) e_data;
