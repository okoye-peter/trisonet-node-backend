import { Router } from "express";
import { protect, restrictTo } from "../middlewares/auth";
import { isBlocked } from "../middlewares/isBlocked";
import { validate } from "../middlewares/validateRequest";
import { ROLES } from "../config/constants";
import * as patronController from "../controllers/patron.controller";
import * as patronValidation from "../validations/patron.validation";

const router = Router();

// All routes here require the user to be logged in and have the PATRON role
router.use(protect);
router.use(isBlocked);
router.use(restrictTo(ROLES.PATRON));

router.get('/dashboard', patronController.getDashboard);
router.get('/plans', patronController.getPlans);
router.get('/members', patronController.getMembers);
// Patron facilitators (members): the leader can deactivate/reactivate or delete their own
router.patch('/members/:id/status', patronController.setFacilitatorStatus);
router.delete('/members/:id', patronController.deleteFacilitator);
router.get('/group-members', patronController.getGroupMembers);
router.get('/beneficiaries', patronController.getBeneficiaries);
router.get('/transactions', patronController.getTransactionsHistory);
router.get('/earnings', patronController.getEarningDashboard);
router.get('/admin-links', patronController.getAdminLinks);
router.get('/admin-member', patronController.getAdminMemberInfo);
router.post('/convert-earnings', patronController.convertEarnings);

router.post(
    '/create-group',
    validate(patronValidation.createGroupSchema),
    patronController.createGroup
);

router.post(
    '/top-up-group',
    validate(patronValidation.topUpGroupSchema),
    patronController.topUpGroup
);

router.post(
    '/add-co-patron',
    validate(patronValidation.addMemberSchema),
    patronController.createOrganizationCoPatron
);

router.post(
    '/members',
    validate(patronValidation.addMemberSchema),
    patronController.addMember
);

router.post(
    '/credit-member',
    validate(patronValidation.creditMemberSchema),
    patronController.creditMember
);

router.post(
    '/fund-group',
    validate(patronValidation.fundGroupSchema),
    patronController.initiateFunding
);

router.get(
    '/funding-status/:reference',
    patronController.checkFundingStatus
);

router.post(
    '/withdrawal/otp',
    patronController.sendWithdrawalOtp
);

export default router;
