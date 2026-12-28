import { openApplicationForm } from '../../../commands/Community/apply.js';
import { APPLY_BUTTON_ID } from '../../../services/applicationPanelService.js';

export default {
  name: APPLY_BUTTON_ID,
  async execute(interaction, client, [roleId]) {
    await openApplicationForm(interaction, (application) => application.roleId === roleId);
  },
};
