import { Module } from '@nestjs/common';
import { DatabaseModule } from '../../database/database.module';
import { ProductMetricsKeyGuard } from './product-metrics-key.guard';
import { ProductEventsService } from './product-events.service';

@Module({
    imports: [DatabaseModule],
    providers: [ProductEventsService, ProductMetricsKeyGuard],
    exports: [ProductEventsService, ProductMetricsKeyGuard],
})
export class ProductEventsModule {}
