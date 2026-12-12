import { ApprovedPreparePackage } from '../../domain/models/approved-prepare-package';
import { SwapQuoteCommand } from '../../domain/models/swap-quote-request';
import { PrepareSwapRequestDto } from '../dto/prepare-swap-request.dto';
import { ApprovedPreparePackageDto } from '../dto/prepare-swap-response.dto';

export class PrepareSwapMapper {
    static toCommand(dto: PrepareSwapRequestDto): SwapQuoteCommand {
        return {
            providerId: dto.providerId,
            sourceAssetId: dto.sourceAssetId,
            network: dto.network,
            originAsset: dto.originAsset,
            destinationAsset: dto.destinationAsset,
            amount: dto.amount,
            swapType: dto.swapType,
            slippageTolerance: dto.slippageTolerance,
            deadline: dto.deadline,
            signerId: dto.signerId,
            recipient: dto.recipient ?? dto.signerId,
            destinationMemo: dto.destinationMemo,
            recipientType:
                dto.recipientType ??
                (dto.recipient ? 'DESTINATION_CHAIN' : dto.authMethod === 'near' ? 'INTENTS' : 'DESTINATION_CHAIN'),
            depositType: dto.depositType,
            refundType: dto.refundType,
            intentsFundingVersion: dto.intentsFundingVersion,
            nearSignerPublicKey: dto.nearSignerPublicKey,
            authMethod: dto.authMethod,
            minDeadlineMs: dto.minDeadlineMs,
        };
    }

    static toResponseDto(packageResult: ApprovedPreparePackage): ApprovedPreparePackageDto {
        return {
            protocol: 'near-intents',
            kind: 'swap',
            quoteHashes: packageResult.quoteHashes,
            tokenDeltas: Object.entries(packageResult.tokenDeltas).map(([assetId, amount]) => ({ assetId, amount })),
            intents: packageResult.intents,
            signerId: packageResult.signerId,
            deadline: packageResult.deadline,
            deadlineTimestamp: new Date(packageResult.deadline).getTime(),
            authMethod: packageResult.authMethod,
            signatureStandard: packageResult.signatureStandard,
            originAsset: packageResult.originAsset,
            destinationAsset: packageResult.destinationAsset,
            amountIn: packageResult.amountIn,
            amountOut: packageResult.amountOut,
            slippageTolerance: packageResult.slippageTolerance,
            quoteExpiration: packageResult.quoteExpiration,
            providerId: packageResult.providerId,
            executionPackage: packageResult.executionPackage,
        };
    }
}
