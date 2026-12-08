import { prisma } from "../config/prisma";
import { AppError } from "../utils/AppError";

export default class RegionService {
    static async isRegionLimitReached(regionId: bigint, role: number): Promise<boolean> {
        const region = await prisma.region.findUnique({ where: { id: regionId } });
        if (!region) {
            throw new AppError('Please select a valid region', 400);
        }
        const count = await prisma.user.count({ where: { regionId, role } });
        return count >= region.max;
    }
}