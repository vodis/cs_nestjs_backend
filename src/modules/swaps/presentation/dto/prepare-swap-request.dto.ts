import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsISO8601, IsNumber, IsOptional, IsString, Matches, Min } from 'class-validator';
import { INTENTS_FUNDING_VERSION, NEAR_INTENTS_SIGNING_KEY_PATTERN } from '../../domain/models/swap-quote-request';

const deadlineExample = new Date(Date.now() + 15 * 60 * 1000).toISOString();

export class PrepareSwapRequestDto {
    @IsOptional()
    @IsString()
    sourceAssetId?: string;

    @IsOptional()
    @IsString()
    network?: string;

    @ApiPropertyOptional({ enum: ['one-click', 'solver-relay'] })
    @IsOptional()
    @IsIn(['one-click', 'solver-relay'])
    providerId?: 'one-click' | 'solver-relay';

    @ApiProperty({ example: 'nep141:eth-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48.omft.near' })
    @IsString()
    originAsset: string;

    @ApiProperty({ example: 'nep141:wrap.near' })
    @IsString()
    destinationAsset: string;

    @ApiProperty({ example: '1000000', description: 'Amount in smallest token units' })
    @IsString()
    @Matches(/^[1-9]\d*$/, { message: 'amount must be a positive integer string' })
    amount: string;

    @ApiProperty({ example: 'EXACT_INPUT' })
    @IsIn(['EXACT_INPUT', 'EXACT_OUTPUT'])
    swapType: 'EXACT_INPUT' | 'EXACT_OUTPUT';

    @ApiProperty({ example: 100, description: 'Slippage tolerance in basis points (100 = 1%)' })
    @IsNumber()
    @Min(0)
    slippageTolerance: number;

    @ApiProperty({ example: deadlineExample })
    @IsISO8601()
    deadline: string;

    @ApiProperty({ example: '0x380b8fa1ebfe8a652dbb55c5a7dec2c683bbd8b9' })
    @IsString()
    signerId: string;

    @ApiPropertyOptional({
        example: 'BYPsjxa3YuZESQz1dKuBw1QSFCSpecsm8nCQhY5xbU1Z',
        description: 'Destination-chain recipient. Defaults to signerId for backward compatibility.',
    })
    @IsOptional()
    @IsString()
    @Matches(/^\S+$/, { message: 'recipient must not contain whitespace' })
    recipient?: string;

    @ApiPropertyOptional({ description: 'XRP destination tag; never the deposit memo' })
    @IsOptional()
    @IsString()
    @Matches(/^(0|[1-9][0-9]{0,9})$/)
    destinationMemo?: string;

    @ApiPropertyOptional({ enum: ['DESTINATION_CHAIN', 'INTENTS', 'CONFIDENTIAL_INTENTS'] })
    @IsOptional()
    @IsIn(['DESTINATION_CHAIN', 'INTENTS', 'CONFIDENTIAL_INTENTS'])
    recipientType?: 'DESTINATION_CHAIN' | 'INTENTS' | 'CONFIDENTIAL_INTENTS';

    @ApiPropertyOptional({ enum: ['ORIGIN_CHAIN', 'INTENTS', 'CONFIDENTIAL_INTENTS'] })
    @IsOptional()
    @IsIn(['ORIGIN_CHAIN', 'INTENTS', 'CONFIDENTIAL_INTENTS'])
    depositType?: 'ORIGIN_CHAIN' | 'INTENTS' | 'CONFIDENTIAL_INTENTS';

    @ApiPropertyOptional({ enum: ['ORIGIN_CHAIN', 'INTENTS', 'CONFIDENTIAL_INTENTS'] })
    @IsOptional()
    @IsIn(['ORIGIN_CHAIN', 'INTENTS', 'CONFIDENTIAL_INTENTS'])
    refundType?: 'ORIGIN_CHAIN' | 'INTENTS' | 'CONFIDENTIAL_INTENTS';

    @ApiPropertyOptional({
        enum: [INTENTS_FUNDING_VERSION],
        description: 'Opt in to public NEAR Intents wallet funding',
    })
    @IsOptional()
    @IsIn([INTENTS_FUNDING_VERSION])
    intentsFundingVersion?: typeof INTENTS_FUNDING_VERSION;

    @ApiPropertyOptional({ description: 'Active NEAR wallet signing key for public Intents funding' })
    @IsOptional()
    @Matches(NEAR_INTENTS_SIGNING_KEY_PATTERN)
    nearSignerPublicKey?: string;

    @ApiProperty({ example: 'evm' })
    @IsIn(['evm', 'near', 'ton', 'solana', 'bitcoin'])
    authMethod: 'evm' | 'near' | 'ton' | 'solana' | 'bitcoin';

    @ApiPropertyOptional({ example: 60000, description: 'Minimum quote validity in milliseconds' })
    @IsOptional()
    @IsNumber()
    @Min(1000)
    minDeadlineMs?: number;
}
