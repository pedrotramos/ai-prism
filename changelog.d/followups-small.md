### Fixed

- **Sharing an agent with a group with a long name shows the right error.** The 256-character limit on a group is now
  measured after converting to lowercase (as the server stores it), and the server and the dialog use the same constant.
  Before, 129 `İ` characters passed the dialog and the server refused on save.
