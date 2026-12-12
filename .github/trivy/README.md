# Reviewed CVE exceptions

The security scan reads `<image>.trivyignore` here for each image (`mariadb.trivyignore` for
`mariadb:11.4`, `teamspeaksystems_teamspeak6-server.trivyignore` for TeamSpeak). Add a CVE only after
checking that it can't be reached in our setup, with a comment saying why and who accepted it, and
always with an expiry: `CVE-2026-12345 exp:2027-03-01`. After the date the alarm fires again.
