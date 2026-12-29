import { mergeProps, splitProps } from "solid-js";

import { CONFIGURATION } from "@revolt/common";

import { type ActiveModal } from ".";
import { AddBotModal } from "./modals/AddBot";
import { AddEmailModal } from "./modals/AddEmail";
import { AddFriendModal } from "./modals/AddFriend";
import { AddFriendToGroupModal } from "./modals/AddFriendToGroup";
import { AddMembersToGroupModal } from "./modals/AddMembersToGroup";
import { AndroidScreenShareSheetModal } from "./modals/AndroidScreenShareSheet";
import { BanMemberModal } from "./modals/BanMember";
import { BanNonMemberModal } from "./modals/BanNonMember";
import { CameraSettingsModal } from "./modals/CameraSettings";
import { ChangelogHistoryModal, ChangelogModal } from "./modals/Changelog";
import { ChannelInfoModal } from "./modals/ChannelInfo";
import { ChannelToggleMatureModal } from "./modals/ChannelToggleMature";
import { ConfirmRelationshipModal } from "./modals/ConfirmRelationship";
import { CreateBotModal } from "./modals/CreateBot";
import { CreateCategoryModal } from "./modals/CreateCategory";
import { CreateChannelModal } from "./modals/CreateChannel";
import { CreateForumPostModal } from "./modals/CreateForumPost";
import { CreateGroupModal } from "./modals/CreateGroup";
import { CreateGroupOrServer } from "./modals/CreateGroupOrServer";
import { CreateInviteModal } from "./modals/CreateInvite";
import { CreateOrJoinServerModal } from "./modals/CreateOrJoinServer";
import { CreatePollModal } from "./modals/CreatePoll";
import { CreateRoleModal } from "./modals/CreateRole";
import { CreateServerModal } from "./modals/CreateServer";
import { CreateSoftResModal } from "./modals/CreateSoftRes";
import { CreateThreadModal } from "./modals/CreateThread";
import { CreateWebhookModal } from "./modals/CreateWebhook";
import { CustomStatusModal } from "./modals/CustomStatus";
import { DeleteAccountConfirmModal } from "./modals/DeleteAccountConfirm";
import { DeleteAccountNoEmailModal } from "./modals/DeleteAccountNoEmail";
import { DeleteAccountRequestedModal } from "./modals/DeleteAccountRequested";
import { DeleteBotModal } from "./modals/DeleteBot";
import { DeleteCategoryModal } from "./modals/DeleteCategory";
import { DeleteChannelModal } from "./modals/DeleteChannel";
import { DeleteMessageModal } from "./modals/DeleteMessage";
import { DeleteRoleModal } from "./modals/DeleteRole";
import { DeleteServerModal } from "./modals/DeleteServer";
import { DiscoverJoinModal } from "./modals/DiscoverJoin";
import { DiscoveryQueueModal } from "./modals/DiscoveryQueue";
import { E2EEDeviceRemovedModal } from "./modals/E2EEDeviceRemoved";
import { E2EEDeviceSharedModal } from "./modals/E2EEDeviceShared";
import { E2EEDisableModal } from "./modals/E2EEDisable";
import { E2EEEnableModal } from "./modals/E2EEEnable";
import { E2EEEnableGroupModal } from "./modals/E2EEEnableGroup";
import { E2EEFinishSetupModal } from "./modals/E2EEFinishSetup";
import { E2EEGroupPlaintextConfirmModal } from "./modals/E2EEGroupPlaintextConfirm";
import { E2EEIdentityChangeModal } from "./modals/E2EEIdentityChange";
import { E2EEPeerDowngradeModal } from "./modals/E2EEPeerDowngrade";
import { E2EEReenrollModal } from "./modals/E2EEReenroll";
import { E2EERemoveDeviceModal } from "./modals/E2EERemoveDevice";
import { E2EEVerifyModal } from "./modals/E2EEVerify";
import { EditCategoryModal } from "./modals/EditCategory";
import { EditEmailModal } from "./modals/EditEmail";
import { EditForumPostTagsModal } from "./modals/EditForumPostTags";
import { EditPasswordModal } from "./modals/EditPassword";
import { EditUsernameModal } from "./modals/EditUsername";
import { EmojiPreviewModal } from "./modals/EmojiPreview";
import {
  EncryptedOnlyLeaveModal,
  EncryptedOnlyOnboardingModal,
} from "./modals/EncryptedOnlyOnboarding";
import { Error2Modal } from "./modals/Error2";
import { FollowChannelModal } from "./modals/FollowChannel";
import { ForwardMessageModal } from "./modals/ForwardMessage";
import { FriendCategoryModal } from "./modals/FriendCategory";
import { FriendGroupsModal } from "./modals/FriendGroups";
import { GuestUpgradeModal } from "./modals/GuestUpgrade";
import { ImageEditorModal } from "./modals/ImageEditor";
import { ImageViewerModal } from "./modals/ImageViewer";
import { ImportDiscordModal } from "./modals/ImportDiscord";
import ImportSourceModal from "./modals/ImportSource";
import { InviteModal } from "./modals/Invite";
import { InviteToServerModal } from "./modals/InviteToServer";
import { JoinServerModal } from "./modals/JoinServer";
import { KickMemberModal } from "./modals/KickMember";
import { LeaveServerModal } from "./modals/LeaveServer";
import { LinkWarningModal } from "./modals/LinkWarning";
import { MFAEnableTOTPModal } from "./modals/MFAEnableTOTP";
import { MFAFlowModal } from "./modals/MFAFlow";
import { MFARecoveryModal } from "./modals/MFARecovery";
import { OnboardingModal } from "./modals/Onboarding";
import { PasskeyNameModal } from "./modals/PasskeyName";
import { PasskeyRemoveModal } from "./modals/PasskeyRemove";
import { PolicyChangeModal } from "./modals/PolicyChange";
import { PollVotersModal } from "./modals/PollVoters";
import { ProtContributeModal } from "./modals/ProtContribute";
import { ProtServerGoalsModal } from "./modals/ProtServerGoals";
import { ProtStoreUnderReviewModal } from "./modals/ProtStoreUnderReview";
import { ProtectedDeviceCapModal } from "./modals/ProtectedDeviceCap";
import { ProtectedOwnerReviewModal } from "./modals/ProtectedOwnerReview";
import { ProtectedRecoveryReviewModal } from "./modals/ProtectedRecoveryReview";
import { ProtectedSeatPickerModal } from "./modals/ProtectedSeatPicker";
import { ProtectedTankModal } from "./modals/ProtectedTank";
import { RemoveMemberModal } from "./modals/RemoveMember";
import { RenameSessionModal } from "./modals/RenameSession";
import { ReportContentModal } from "./modals/ReportContent";
import { ReportQueueModal } from "./modals/ReportQueue";
import { ResetBotTokenModal } from "./modals/ResetBotToken";
import { ScheduleMessageModal } from "./modals/ScheduleMessage";
import { ScreenShareAudioSourceModal } from "./modals/ScreenShareAudioSource";
import { ScreenSharePickerModal } from "./modals/ScreenSharePicker";
import { ScreenShareSettingsModal } from "./modals/ScreenShareSettings";
import { ServerIdentityModal } from "./modals/ServerIdentity";
import { ServerInfoModal } from "./modals/ServerInfo";
import { SettingsModal } from "./modals/Settings";
import { SignOutModal } from "./modals/SignOut";
import { SignOutSessionsModal } from "./modals/SignOutSessions";
import { SignedOutModal } from "./modals/SignedOut";
import { SoftResExportModal } from "./modals/SoftResExport";
import { SoftResReserveModal } from "./modals/SoftResReserve";
import { SupportSlogaModal } from "./modals/SupportSloga";
import { SuspendUserModal } from "./modals/SuspendUser";
import { TakedownQueueModal } from "./modals/TakedownQueue";
import { TimelockComposeModal } from "./modals/TimelockCompose";
import { TimeoutMemberModal } from "./modals/TimeoutMember";
import { UserProfileModal } from "./modals/UserProfile";
import { UserProfileMutualFriendsModal } from "./modals/UserProfileMutualFriends";
import { UserProfileMutualGroupsModal } from "./modals/UserProfileMutualGroups";
import { UserProfileRolesModal } from "./modals/UserProfileRoles";

/**
 * Render the modal
 */
/* eslint-disable solid/reactivity */
/* eslint-disable solid/components-return-once */
export function RenderModal(props: ActiveModal & { onClose: () => void }) {
  if (CONFIGURATION.DEBUG) {
    console.info(
      "components/modal — modal renderer created for type:",
      props.props.type,
    );
  }

  const [modal2Props] = splitProps(props, ["show", "onClose"]);
  const modalProps = mergeProps(props.props, modal2Props);

  switch (modalProps.type) {
    case "add_bot":
      return <AddBotModal {...modalProps} />;
    case "add_email":
      return <AddEmailModal {...modalProps} />;
    case "guest_upgrade":
      return <GuestUpgradeModal {...modalProps} />;
    case "add_friend":
      return <AddFriendModal {...modalProps} />;
    case "ban_member":
      return <BanMemberModal {...modalProps} />;
    case "ban_non_member":
      return <BanNonMemberModal {...modalProps} />;
    case "suspend_user":
      return <SuspendUserModal {...modalProps} />;
    case "changelog":
      return <ChangelogModal {...modalProps} />;
    case "changelog_history":
      return <ChangelogHistoryModal {...modalProps} />;
    case "add_members_to_group":
      return <AddMembersToGroupModal {...modalProps} />;
    case "add_friend_to_group":
      return <AddFriendToGroupModal {...modalProps} />;
    case "friend_groups":
      return <FriendGroupsModal {...modalProps} />;
    case "friend_category":
      return <FriendCategoryModal {...modalProps} />;
    case "unfriend_user":
    case "block_user":
      return <ConfirmRelationshipModal {...modalProps} />;
    case "channel_info":
      return <ChannelInfoModal {...modalProps} />;
    case "channel_toggle_mature":
      return <ChannelToggleMatureModal {...modalProps} />;
    case "create_bot":
      return <CreateBotModal {...modalProps} />;
    case "create_category":
      return <CreateCategoryModal {...modalProps} />;
    case "create_channel":
      return <CreateChannelModal {...modalProps} />;
    case "create_group":
      return <CreateGroupModal {...modalProps} />;
    case "create_invite":
      return <CreateInviteModal {...modalProps} />;
    case "create_or_join_server":
      return <CreateOrJoinServerModal {...modalProps} />;
    case "create_group_or_server":
      return <CreateGroupOrServer {...modalProps} />;
    case "create_role":
      return <CreateRoleModal {...modalProps} />;
    case "create_server":
      return <CreateServerModal {...modalProps} />;
    case "import_discord":
      return <ImportDiscordModal {...modalProps} />;
    case "import_source":
      return <ImportSourceModal {...modalProps} />;
    case "create_thread":
      return <CreateThreadModal {...modalProps} />;
    case "create_forum_post":
      return <CreateForumPostModal {...modalProps} />;
    case "edit_forum_post_tags":
      return <EditForumPostTagsModal {...modalProps} />;
    case "create_poll":
      return <CreatePollModal {...modalProps} />;
    case "poll_voters":
      return <PollVotersModal {...modalProps} />;
    case "create_softres":
      return <CreateSoftResModal {...modalProps} />;
    case "softres_reserve":
      return <SoftResReserveModal {...modalProps} />;
    case "softres_export":
      return <SoftResExportModal {...modalProps} />;
    case "forward_message":
      return <ForwardMessageModal {...modalProps} />;
    case "schedule_message":
      return <ScheduleMessageModal {...modalProps} />;
    case "timelock_compose":
      return <TimelockComposeModal {...modalProps} />;
    case "follow_channel":
      return <FollowChannelModal {...modalProps} />;
    case "create_webhook":
      return <CreateWebhookModal {...modalProps} />;
    case "custom_status":
      return <CustomStatusModal {...modalProps} />;
    case "delete_account_confirm":
      return <DeleteAccountConfirmModal {...modalProps} />;
    case "delete_account_no_email":
      return <DeleteAccountNoEmailModal {...modalProps} />;
    case "delete_account_requested":
      return <DeleteAccountRequestedModal {...modalProps} />;
    case "delete_bot":
      return <DeleteBotModal {...modalProps} />;
    case "delete_channel":
      return <DeleteChannelModal {...modalProps} />;
    case "delete_category":
      return <DeleteCategoryModal {...modalProps} />;
    case "delete_message":
      return <DeleteMessageModal {...modalProps} />;
    case "delete_role":
      return <DeleteRoleModal {...modalProps} />;
    case "delete_server":
      return <DeleteServerModal {...modalProps} />;
    case "edit_email":
      return <EditEmailModal {...modalProps} />;
    case "edit_password":
      return <EditPasswordModal {...modalProps} />;
    case "edit_username":
      return <EditUsernameModal {...modalProps} />;
    case "emoji_preview":
      return <EmojiPreviewModal {...modalProps} />;
    case "error2":
      return <Error2Modal {...modalProps} />;
    case "e2ee_enable":
      return <E2EEEnableModal {...modalProps} />;
    case "e2ee_disable":
      return <E2EEDisableModal {...modalProps} />;
    case "encrypted_only_onboarding":
      return <EncryptedOnlyOnboardingModal {...modalProps} />;
    case "encrypted_only_leave":
      return <EncryptedOnlyLeaveModal {...modalProps} />;
    case "e2ee_reenroll":
      return <E2EEReenrollModal {...modalProps} />;
    case "e2ee_finish_setup":
      return <E2EEFinishSetupModal {...modalProps} />;
    case "e2ee_device_shared":
      return <E2EEDeviceSharedModal {...modalProps} />;
    case "e2ee_device_removed":
      return <E2EEDeviceRemovedModal {...modalProps} />;
    case "e2ee_remove_device":
      return <E2EERemoveDeviceModal {...modalProps} />;
    case "e2ee_identity_change":
      return <E2EEIdentityChangeModal {...modalProps} />;
    case "e2ee_peer_downgrade":
      return <E2EEPeerDowngradeModal {...modalProps} />;
    case "e2ee_verify":
      return <E2EEVerifyModal {...modalProps} />;
    case "e2ee_enable_group":
      return <E2EEEnableGroupModal {...modalProps} />;
    case "e2ee_group_plaintext_confirm":
      return <E2EEGroupPlaintextConfirmModal {...modalProps} />;
    case "protected_seat_picker":
      return <ProtectedSeatPickerModal {...modalProps} />;
    case "prot_tank":
      return <ProtectedTankModal {...modalProps} />;
    case "prot_contribute":
      return <ProtContributeModal {...modalProps} />;
    case "prot_server_goals":
      return <ProtServerGoalsModal {...modalProps} />;
    case "prot_store_under_review":
      return <ProtStoreUnderReviewModal {...modalProps} />;
    case "protected_device_cap":
      return <ProtectedDeviceCapModal {...modalProps} />;
    case "protected_owner_review":
      return <ProtectedOwnerReviewModal {...modalProps} />;
    case "protected_recovery_review":
      return <ProtectedRecoveryReviewModal {...modalProps} />;
    case "image_editor":
      return <ImageEditorModal {...modalProps} />;
    case "image_viewer":
      return <ImageViewerModal {...modalProps} />;
    case "discover_join":
      return <DiscoverJoinModal {...modalProps} />;
    case "discovery_queue":
      return <DiscoveryQueueModal {...modalProps} />;
    case "invite":
      return <InviteModal {...modalProps} />;
    case "invite_to_server":
      return <InviteToServerModal {...modalProps} />;
    case "join_server":
      return <JoinServerModal {...modalProps} />;
    case "kick_member":
      return <KickMemberModal {...modalProps} />;
    case "timeout_member":
      return <TimeoutMemberModal {...modalProps} />;
    case "leave_server":
      return <LeaveServerModal {...modalProps} />;
    case "link_warning":
      return <LinkWarningModal {...modalProps} />;
    case "mfa_enable_totp":
      return <MFAEnableTOTPModal {...modalProps} />;
    case "mfa_flow":
      return <MFAFlowModal {...modalProps} />;
    case "mfa_recovery":
      return <MFARecoveryModal {...modalProps} />;
    case "onboarding":
      return <OnboardingModal {...modalProps} />;
    case "passkey_name":
      return <PasskeyNameModal {...modalProps} />;
    case "passkey_remove":
      return <PasskeyRemoveModal {...modalProps} />;
    case "policy_change":
      return <PolicyChangeModal {...modalProps} />;
    case "rename_session":
      return <RenameSessionModal {...modalProps} />;
    case "report_content":
      return <ReportContentModal {...modalProps} />;
    case "report_queue":
      return <ReportQueueModal {...modalProps} />;
    case "takedown_queue":
      return <TakedownQueueModal {...modalProps} />;
    case "server_identity":
      return <ServerIdentityModal {...modalProps} />;
    case "server_info":
      return <ServerInfoModal {...modalProps} />;
    case "settings":
      return <SettingsModal {...modalProps} />;
    case "signed_out":
      return <SignedOutModal {...modalProps} />;
    case "sign_out":
      return <SignOutModal {...modalProps} />;
    case "sign_out_sessions":
      return <SignOutSessionsModal {...modalProps} />;
    case "support_sloga":
      return <SupportSlogaModal {...modalProps} />;
    case "user_profile":
      return <UserProfileModal {...modalProps} />;
    case "user_profile_roles":
      return <UserProfileRolesModal {...modalProps} />;
    case "user_profile_mutual_friends":
      return <UserProfileMutualFriendsModal {...modalProps} />;
    case "user_profile_mutual_groups":
      return <UserProfileMutualGroupsModal {...modalProps} />;
    case "reset_bot_token":
      return <ResetBotTokenModal {...modalProps} />;
    case "edit_category":
      return <EditCategoryModal {...modalProps} />;
    case "remove_member":
      return <RemoveMemberModal {...modalProps} />;

    case "screen_share_settings":
      return <ScreenShareSettingsModal {...modalProps} />;
    case "screen_share_picker":
      return <ScreenSharePickerModal {...modalProps} />;
    case "camera_settings":
      return <CameraSettingsModal {...modalProps} />;
    case "android_screen_share_sheet":
      return <AndroidScreenShareSheetModal {...modalProps} />;
    case "screen_share_audio_source":
      return <ScreenShareAudioSourceModal {...modalProps} />;
    default:
      console.error(
        "Failed to create modal for",
        props.props.type,
        "as it is not registered.",
      );
  }
}
