### Changed

- The header of a tool-steps card now shows how its own steps ended, even while the answer is still streaming. While any step is still running, the card shows a pulsing sparkle, even if another step has already failed. Once no step is running, it shows a check if none failed, or an alert icon with an "N failed" label if at least one failed (including a partial failure).
- If the turn was stopped on the card's last tool-steps group, or a step was left running, the header shows a neutral stop icon instead of a spinner or a check. When a step had also failed, the "N failed" label stays next to the stop icon.
- Each icon has an accessible name. Cards that only hold the model's reasoning, with no tool steps, keep the static sparkle.
