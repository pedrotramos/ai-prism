### Fixed

- **The admin's switch for scheduled tasks is now a full kill switch.** With it off, no user's refresh token is presented for any reason: besides running nothing, the keep-alive that renews idle grants no longer lists owners or mints either (the key-ring rotation, which uses no user token, continues). Turning the switch back on resumes the keep-alive at the next database wake that already happens, with no new timer. Grants that age out while the switch is off must be renewed by their owners.
