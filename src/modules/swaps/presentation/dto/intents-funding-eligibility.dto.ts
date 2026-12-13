import { ApiProperty } from '@nestjs/swagger';
import { Length, Matches } from 'class-validator';
import { NEAR_INTENTS_SIGNING_KEY_PATTERN } from '../../domain/models/swap-quote-request';

export class IntentsFundingEligibilityDto {
    @ApiProperty({ example: 'alice.near' })
    @Length(2, 64)
    @Matches(/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/)
    account: string;

    @ApiProperty({ description: 'Active NEAR wallet signing key for public Intents funding' })
    @Matches(NEAR_INTENTS_SIGNING_KEY_PATTERN)
    nearSignerPublicKey: string;
}
