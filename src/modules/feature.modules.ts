import { Global, Module } from '@nestjs/common';
import { AddressesController } from './addresses/addresses.controller';
import { AdminController } from './admin/admin.controller';
import { TeamController } from './admin/team.controller';
import { UsersAdminController } from './admin/users.controller';
import { AuthController } from './auth/auth.controller';
import { AuthService } from './auth/auth.service';
import { GoogleVerifier } from './auth/google-verifier.service';
import { PhoneOtpService } from './auth/phone-otp.service';
import { CartController } from './cart/cart.controller';
import { CartService } from './cart/cart.service';
import { CategoriesController } from './catalog/categories.controller';
import { PriceListController } from './catalog/price-list.controller';
import { SizesController } from './catalog/sizes.controller';
import { ProductsController } from './catalog/products.controller';
import { ProductsService } from './catalog/products.service';
import { DeliveriesController } from './deliveries/deliveries.controller';
import { DeliveriesService } from './deliveries/deliveries.service';
import { DriversController } from './drivers/drivers.controller';
import { DriversService } from './drivers/drivers.service';
import { VehicleTypesController } from './drivers/vehicle-types.controller';
import { OffersAdminController, OffersController } from './offers/offers.controller';
import { OffersService } from './offers/offers.service';
import { OrdersController } from './orders/orders.controller';
import { OrdersService } from './orders/orders.service';
import { DispatchController } from './orders/dispatch.controller';
import { DispatchService } from './orders/dispatch.service';
import { RealtimeGateway } from './realtime/realtime.gateway';
import { RealtimeService } from './realtime/realtime.service';
import { ReportsController } from './reports/reports.controller';
import { DailySummaryController, DailySummaryService } from './reports/daily-summary';
import { UploadsController } from './uploads/uploads.controller';
import { ServiceAreasController } from './service-areas/service-areas.controller';
import { ServiceAreasService } from './service-areas/service-areas.service';
import { AppVersionController, SettingsController, SettingsService } from './settings/settings.controller';
import { NoticeController } from './settings/notice.controller';
import { MyPaymentsController, PaymentsAdminController, PaymentsController, RazorpayWebhookController } from './payments/payments.controller';
import { PaymentsService } from './payments/payments.service';
import { RazorpayClient } from './payments/razorpay.client';
import { UsersController } from './users/users.controller';
import { GeoController } from './geo/geo.controller';
import { RoutingService } from './routing/routing.service';
import { RoadDistanceService } from './routing/road-distance.service';
import { GeoService } from './geo/geo.service';
import { SmsController } from './sms/sms.controller';
import { SmsService } from './sms/sms.service';
import { OtpGenerator } from './sms/otp';
import { MarketingController } from './sms/marketing.controller';
import { PromoPushService } from './sms/promo-push.service';
import { BroadcastService } from './sms/broadcast.service';
import { PushService } from './sms/push.service';
import { WhatsAppAdminService } from './sms/whatsapp-admin.service';
import {
  NotificationsController,
  WhatsAppSetupController,
  WhatsAppWebController,
  WhatsAppWebhookController,
} from './sms/notifications.controller';
import { WhatsAppWebSession } from './sms/whatsapp-web.session';

@Global()
@Module({ providers: [RealtimeService], exports: [RealtimeService] })
export class RealtimeModule {}

/** Customer/driver/admin messaging: WhatsApp or SMS gateways, push notifications, OTP codes. */
@Global()
@Module({
  controllers: [SmsController, NotificationsController, MarketingController, WhatsAppSetupController, WhatsAppWebhookController, WhatsAppWebController],
  providers: [SmsService, OtpGenerator, PushService, PromoPushService, BroadcastService, WhatsAppAdminService, WhatsAppWebSession],
  exports: [SmsService, OtpGenerator, PushService],
})
export class SmsModule {}

/** Admin-managed geofences; the resolver is used by addresses and checkout. */
@Global()
@Module({
  controllers: [ServiceAreasController, SettingsController, AppVersionController, NoticeController],
  providers: [ServiceAreasService, SettingsService, RoadDistanceService],
  exports: [ServiceAreasService, SettingsService, RoadDistanceService],
})
export class ServiceAreasModule {}

@Module({ controllers: [AuthController], providers: [AuthService, GoogleVerifier, PhoneOtpService] })
export class AuthModule {}

@Module({ controllers: [UsersController] })
export class UsersModule {}

/** Reverse geocoding (coordinates → address). */
@Module({ controllers: [GeoController], providers: [GeoService] })
export class GeoModule {}

@Module({ controllers: [AddressesController] })
export class AddressesModule {}

/** Categories, sizes, products and product image uploads. */
@Module({
  controllers: [CategoriesController, SizesController, ProductsController, PriceListController, UploadsController],
  providers: [ProductsService],
})
export class CatalogModule {}

@Module({ controllers: [CartController], providers: [CartService] })
export class CartModule {}

/** Orders, checkout (with customer offers) and tracking. */
@Module({
  controllers: [
    OrdersController,
    DispatchController,
    PaymentsController,
    PaymentsAdminController,
    MyPaymentsController,
    RazorpayWebhookController,
    OffersController,
    OffersAdminController,
  ],
  providers: [OrdersService, DispatchService, RoutingService, PaymentsService, RazorpayClient, OffersService],
})
export class OrdersModule {}

/** Driver profiles plus the Socket.IO gateway (which handles driver location). */
@Module({
  controllers: [DriversController, VehicleTypesController],
  providers: [DriversService, RealtimeGateway],
  exports: [DriversService],
})
export class DriversModule {}

@Module({ controllers: [DeliveriesController], providers: [DeliveriesService, RoutingService] })
export class DeliveriesModule {}

/** Admin dashboard and reports. */
@Module({
  controllers: [AdminController, TeamController, UsersAdminController, ReportsController, DailySummaryController],
  providers: [DailySummaryService],
})
export class AdminModule {}
